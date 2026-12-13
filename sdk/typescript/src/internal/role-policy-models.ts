import { isDeepStrictEqual } from "node:util";
import { parseDeployment } from "./configuration.js";
import { HeimdallError } from "./errors.js";
import { PinnedModel } from "./model-binding.js";
import type { WorkspaceRolePolicyOptions } from "./role-policy.js";
import type { Binding } from "./rolepolicy/types.js";
import { validBinding } from "./rolepolicy/tuples.js";

type Deployment = ReturnType<typeof parseDeployment>;

const key = ({ storeId, modelId, modelHash, manifestVersion }: Binding) =>
  [storeId, modelId, modelHash, manifestVersion].join("|");
const invalid = (): never => {
  throw new HeimdallError("invalid_argument");
};
const groups = (values: Record<string, string[]>) =>
  Object.fromEntries(Object.entries(values).map(([name, items]) => [name, [...items].sort()]));

function compatible(current: Deployment, previous: Deployment): boolean {
  const { config: active, artifact, manifest } = current;
  const { config: old, artifact: oldArtifact, manifest: oldManifest } = previous;
  return (
    old.productId === active.productId &&
    old.environment === active.environment &&
    old.issuer === active.issuer &&
    old.audience === active.audience &&
    old.zitadelProjectId === active.zitadelProjectId &&
    old.clientId === active.clientId &&
    old.clientKey === active.clientKey &&
    (old.transportProfile ?? "production") === (active.transportProfile ?? "production") &&
    old.openfga.url === active.openfga.url &&
    old.openfga.privateHttpOrigin === active.openfga.privateHttpOrigin &&
    old.openfga.storeId === active.openfga.storeId &&
    old.manifestVersion < active.manifestVersion &&
    (old.openfga.modelId !== active.openfga.modelId ||
      oldArtifact.modelHash === artifact.modelHash) &&
    !!oldArtifact.rolePolicy &&
    !!artifact.rolePolicy &&
    oldManifest.ownerRole === manifest.ownerRole &&
    (oldManifest.multipleOwners ?? false) === (manifest.multipleOwners ?? false) &&
    isDeepStrictEqual(oldArtifact.roles, artifact.roles) &&
    isDeepStrictEqual(oldArtifact.permissions, artifact.permissions) &&
    isDeepStrictEqual(oldArtifact.resources, artifact.resources) &&
    isDeepStrictEqual(groups(oldManifest.roles), groups(manifest.roles)) &&
    isDeepStrictEqual(groups(oldManifest.delegation), groups(manifest.delegation))
  );
}

/** Capture only verified deployment inputs, using the current OpenFGA credential and endpoint. */
export function capturePreviousRolePolicyModels(
  current: Deployment,
  options: WorkspaceRolePolicyOptions | undefined,
  credential: (signal: AbortSignal) => Promise<string>,
) {
  const previous = options?.previousDeployments;
  if (previous === undefined) return undefined;
  if (!Array.isArray(previous) || typeof credential !== "function") return invalid();
  const models = new Map<string, PinnedModel>();
  for (const candidate of previous) {
    const old = parseDeployment(candidate?.configJSON, candidate?.manifestJSON);
    if (!compatible(current, old)) return invalid();
    const { config, manifest, artifact } = old;
    const binding = {
      storeId: config.openfga.storeId,
      modelId: config.openfga.modelId,
      modelHash: artifact.modelHash,
      manifestVersion: config.manifestVersion,
    };
    const id = key(binding);
    if (models.has(id)) return invalid();
    models.set(
      id,
      new PinnedModel(
        {
          ...current.config.openfga,
          modelId: binding.modelId,
          profile: current.config.transportProfile ?? "production",
        },
        manifest,
        config,
        artifact,
        credential,
      ),
    );
  }
  if (!models.size) return undefined;
  return async function resolve(binding: Binding, signal: AbortSignal): Promise<PinnedModel> {
    const model = validBinding(binding) ? models.get(key(binding)) : undefined;
    if (!model) throw new HeimdallError("unavailable");
    const verified = await model.verify(signal);
    if (
      verified.storeId !== binding.storeId ||
      verified.modelId !== binding.modelId ||
      verified.modelHash !== binding.modelHash
    )
      throw new HeimdallError("unavailable");
    return model;
  };
}
