import { createHash } from "node:crypto";
import type { Principal } from "../runtime.js";
import { providerId, providerRequest } from "../provisioning/provider-request.js";
import type { AuditedAuthentication } from "./audited-authentication.js";
import { bounded } from "./cancellation.js";
import { RecordCipher } from "./envelopes.js";
import { HeimdallError, checkCancellation } from "./errors.js";
import { decodeIdentity, encodeIdentity } from "./identity-encoding.js";
import type { PinnedModel } from "./model-binding.js";
import type { WorkspaceRecords } from "./postgres/workspaces.js";
import { workspaceGate } from "./workspace-contract.js";
import { ProviderThrottled } from "./provider-backoff.js";

type MemberKind = "human" | "agent";
export type MemberQuery = Readonly<{
  include?: readonly "displayName"[];
  limit?: number;
  cursor?: string;
  signal: AbortSignal;
}>;
export type Member = Readonly<{
  principal: string;
  kind: MemberKind;
  directRoles: readonly string[];
  status: "active";
  /** Present for a successfully resolved human profile. An empty name is a valid value. */
  displayName?: string;
}>;
export type MemberPage = Readonly<{
  items: readonly Member[];
  nextCursor: string | null;
}>;
type DirectoryScope = Readonly<{ productId: string; environment: string; workspaceId: string }>;
type KindResolver = (
  identity: Readonly<{ issuer: string; subject: string }>,
  signal: AbortSignal,
) => Promise<MemberKind>;
export type MembershipDirectoryOptions = Readonly<{
  /** A workspace permission declared in the manifest. */
  permission: string;
  activeKeyId: string;
  keys: Readonly<Record<string, Uint8Array>>;
  /** Classification from current logical agent registrations and human identity bindings. */
  resolveKind?: KindResolver;
  /** Declare a deployment with only human memberships, in place of a kind resolver. */
  humanOnly?: true;
  zitadel?: Readonly<{
    displayNamePermission: string;
    token(scope: DirectoryScope, signal: AbortSignal): Promise<string>;
  }>;
}>;

type CursorPosition = {
  schemaVersion: 1;
  phase: "owners" | "members";
  position: string;
  expiresAt: number;
  issuedAt: number;
};
const cursorLifetime = 900_000;

export type MembershipDirectory = ReturnType<typeof createMembershipDirectory>;
export function createMembershipDirectory(
  options: MembershipDirectoryOptions,
  permissions: readonly string[],
  issuer: string,
  profile: "production" | "loopback",
) {
  if (
    !options ||
    !permissions.includes(options.permission) ||
    (options.humanOnly !== undefined && options.humanOnly !== true) ||
    (options.humanOnly === true
      ? options.resolveKind !== undefined
      : typeof options.resolveKind !== "function")
  )
    throw new HeimdallError("invalid_argument");
  const zitadel = options.zitadel;
  if (
    zitadel !== undefined &&
    (!zitadel ||
      !permissions.includes(zitadel.displayNamePermission) ||
      typeof zitadel.token !== "function" ||
      new URL(issuer).pathname !== "/")
  )
    throw new HeimdallError("invalid_argument");

  const resolveKind = options.resolveKind;
  const token = zitadel?.token.bind(zitadel);
  return {
    permission: options.permission,
    cipher: new RecordCipher(options.activeKeyId, options.keys ?? {}),
    async kind(identity: Parameters<KindResolver>[0], signal: AbortSignal): Promise<MemberKind> {
      if (!resolveKind) return "human";
      try {
        const kind = await bounded((s) => resolveKind(Object.freeze(identity), s), signal);
        if (kind === "human" || kind === "agent") return kind;
      } catch {
        checkCancellation(signal);
      }
      throw new HeimdallError("unavailable");
    },
    displayNamePermission: zitadel?.displayNamePermission,
    async displayName(subject: string, scope: DirectoryScope, signal: AbortSignal) {
      if (!token || !providerId(subject)) throw new HeimdallError("unavailable");
      const operation = AbortSignal.any([signal, AbortSignal.timeout(5_000)]);
      type Reply = {
        user?: {
          userId?: unknown;
          machine?: unknown;
          human?: { profile?: { displayName?: unknown } };
        };
      };
      try {
        const key = await bounded((s) => token(scope, s), operation);
        const request = providerRequest(issuer, key, profile, operation);
        const response = await request<Reply>("/v2/users/" + subject);
        if (response === null) return undefined;
        const user = response.user;
        const human = user?.human;
        const name = human?.profile?.displayName;
        if (
          user?.userId !== subject ||
          user.machine !== undefined ||
          !human ||
          typeof human !== "object" ||
          Array.isArray(human) ||
          (human.profile !== undefined &&
            (!human.profile ||
              typeof human.profile !== "object" ||
              Array.isArray(human.profile))) ||
          (name !== undefined &&
            (typeof name !== "string" || !name.isWellFormed() || Buffer.byteLength(name) > 4096))
        )
          throw new HeimdallError("unavailable");
        return name ?? "";
      } catch (error) {
        checkCancellation(signal);
        if (error instanceof ProviderThrottled) throw error;
        throw new HeimdallError("unavailable");
      }
    },
  };
}

export function openMemberCursor(
  cipher: RecordCipher,
  scope: Parameters<RecordCipher["open"]>[0],
  cursor: string,
  now: number,
): CursorPosition {
  try {
    const value: CursorPosition = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(cipher.open(scope, cursor)),
    );
    if (
      value.schemaVersion === 1 &&
      (value.phase === "owners" || value.phase === "members") &&
      typeof value.position === "string" &&
      value.position.isWellFormed() &&
      Buffer.byteLength(value.position) <= 8192 &&
      (value.phase === "members" || value.position !== "") &&
      Number.isSafeInteger(value.issuedAt) &&
      value.issuedAt >= 0 &&
      value.issuedAt <= now &&
      Number.isSafeInteger(value.expiresAt) &&
      value.expiresAt === value.issuedAt + cursorLifetime &&
      now < value.expiresAt
    )
      return value;
  } catch {
    // Invalid or unauthenticated continuation.
  }
  throw new HeimdallError("invalid_argument");
}

type CursorBinding = {
  principal: string;
  storeId: string;
  modelId: string;
  manifestVersion: number;
  policyVersion: string;
  permission: string;
  fieldPermission: string;
  limit: number;
};
export function memberCursorScope(scope: DirectoryScope, binding: CursorBinding) {
  const recordKey = createHash("sha256")
    .update(
      JSON.stringify([
        scope.workspaceId,
        binding.principal,
        binding.storeId,
        binding.modelId,
        binding.manifestVersion,
        binding.policyVersion,
        binding.permission,
        binding.fieldPermission,
        binding.limit,
      ]),
    )
    .digest("hex");
  return {
    productId: scope.productId,
    environment: scope.environment,
    kind: "membership_cursor" as const,
    recordKey,
  };
}

export function membershipList(
  workspaceId: string,
  config: {
    productId: string;
    environment: string;
    issuer: string;
    manifestVersion: number;
    openfga: { storeId: string; modelId: string };
  },
  policyVersion: string,
  ownerRole: string,
  workspaces: Pick<WorkspaceRecords, "get">,
  auth: AuditedAuthentication,
  model: PinnedModel,
  managed?: {
    policy: MembershipDirectory;
    allows(id: string, signal: AbortSignal): Promise<boolean>;
  },
) {
  const { productId, environment, issuer, manifestVersion, openfga } = config;
  const scope = Object.freeze({ productId, environment, workspaceId });
  return async function list(actor: Principal, query: MemberQuery): Promise<MemberPage> {
    const { signal, include, limit = 20, cursor = "" } = query ?? {};
    if (
      !(signal instanceof AbortSignal) ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 100 ||
      typeof cursor !== "string" ||
      cursor.length > 12_000 ||
      (include !== undefined &&
        (!Array.isArray(include) ||
          (include.length !== 0 && (include.length !== 1 || include[0] !== "displayName"))))
    )
      throw new HeimdallError("invalid_argument");

    const displayName = include?.length === 1;
    const items: Member[] = [];
    let nextCursor: string | null = null;
    const allowed = await auth.checkPermission(
      actor,
      workspaceId,
      "membership.list",
      openfga.modelId,
      manifestVersion,
      async (operation) => {
        if (!managed || (await managed.allows(workspaceId, operation)) !== true) return false;
        const directory = managed.policy;
        const active = await workspaces.get(workspaceId, operation);
        if (!active || workspaceGate(active, scope) !== "check_relationships") return false;
        const principal = encodeIdentity(actor.issuer, actor.subject);
        if (!(await model.check(principal, workspaceId, directory.permission, operation)))
          return false;
        const fieldPermission = displayName ? directory.displayNamePermission : "";
        if (
          displayName &&
          (!fieldPermission ||
            !(await model.check(principal, workspaceId, fieldPermission, operation)))
        )
          return false;
        const binding = memberCursorScope(scope, {
          principal,
          storeId: openfga.storeId,
          modelId: openfga.modelId,
          manifestVersion,
          policyVersion,
          permission: directory.permission,
          fieldPermission: fieldPermission ?? "",
          limit,
        });
        const now = Date.now();
        const after: CursorPosition = cursor
          ? openMemberCursor(directory.cipher, binding, cursor, now)
          : {
              schemaVersion: 1,
              phase: "owners",
              position: "",
              issuedAt: now,
              expiresAt: now + cursorLifetime,
            };
        const page = await model.directoryCandidates(
          workspaceId,
          ownerRole,
          after.phase,
          after.position || null,
          limit,
          operation,
        );
        for (const principal of page.users) {
          let identity: ReturnType<typeof decodeIdentity>;
          try {
            identity = decodeIdentity(principal);
          } catch {
            throw new HeimdallError("unavailable");
          }
          if (identity.issuer !== issuer) continue;
          const current = await model.directoryMembership(
            principal,
            workspaceId,
            ownerRole,
            operation,
          );
          if (after.phase === "owners" ? !current.owner : !current.member || current.owner)
            continue;
          const kind = await directory.kind(identity, operation);
          const name =
            displayName && kind === "human"
              ? await directory.displayName(identity.subject, scope, operation)
              : undefined;
          items.push({
            principal,
            kind,
            directRoles: current.directRoles,
            status: "active",
            ...(name === undefined ? {} : { displayName: name }),
          });
        }
        const current = await workspaces.get(workspaceId, operation);
        if (
          !current ||
          workspaceGate(current, scope) !== "check_relationships" ||
          current.revision !== active.revision ||
          (await managed.allows(workspaceId, operation)) !== true
        )
          return false;
        if (page.next || after.phase === "owners") {
          const next = {
            ...after,
            phase: page.next ? after.phase : "members",
            position: page.next ?? "",
          };
          nextCursor = directory.cipher.seal(binding, Buffer.from(JSON.stringify(next), "utf8"));
        }
        return true;
      },
      signal,
    );
    if (!allowed) throw new HeimdallError("forbidden");
    return { items, nextCursor };
  };
}
