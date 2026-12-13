import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { readSetupStatus, setupProduct } from "@techsavvyash/heimdall-sdk/provisioning";
import {
  newProviderState,
  providerDisk,
  roles,
  validateProviderState,
  withProviderLock,
} from "./provider-state.mjs";
import { awaitProjection, provider, systemCredential } from "./provider-zitadel.mjs";

const productId = "documents";
const environment = "demo";
const localIssuer = "http://127.0.0.1:8088";
const localOpenFGA = "http://127.0.0.1:8089";
const callback = "http://127.0.0.1:18116/callback";
const projectName = "Heimdall Documents";

async function ensureProviderEntry(record, read, create, validate, save, signal) {
  if (record.phase === "unstarted") {
    if (await read()) throw new Error("Documents provider ID already exists before creation");
    record.phase = "dispatched";
    await save();
    // A response loss leaves the dispatch marker intact. Replay may verify the
    // preallocated ID but cannot issue a second create for an uncertain request.
    await create();
  }
  const observed =
    record.phase === "confirmed" ? await read() : await awaitProjection(read, signal);
  if (!observed)
    throw new Error("Documents provider entry is missing or its creation is unresolved");
  validate(observed);
  if (record.phase !== "confirmed") {
    record.phase = "confirmed";
    await save();
  }
}

/** Explicit product-side bootstrap for the pinned local Documents demo. */
export async function provision({
  pool,
  stateDir,
  issuer,
  openfgaUrl,
  openfgaKey,
  adminKey,
  loginKey,
  manifest,
  signal,
}) {
  const web = manifest?.clients?.web;
  if (
    issuer !== localIssuer ||
    openfgaUrl !== localOpenFGA ||
    manifest?.productId !== productId ||
    !web ||
    Object.keys(manifest.clients).length !== 1 ||
    web.transportProfile !== "loopback" ||
    !isDeepStrictEqual(web.redirectUris, [callback]) ||
    typeof stateDir !== "string" ||
    !stateDir.trim() ||
    !(signal instanceof AbortSignal) ||
    typeof openfgaKey !== "string" ||
    !/^[\x21-\x7e]{1,4096}(?![\s\S])/.test(openfgaKey)
  )
    throw new Error("Documents seed requires its pinned loopback deployment and web callback");

  const manifestJSON = JSON.stringify(manifest);
  const fingerprint = createHash("sha256")
    .update(JSON.stringify([productId, environment, issuer, openfgaUrl, projectName, manifestJSON]))
    .digest("hex");
  const admin = systemCredential(issuer, "heimdall-fixture-admin", adminKey);
  const login = systemCredential(issuer, "login-client", loginKey);
  const zitadel = provider(issuer, admin, login, signal);
  return withProviderLock(pool, signal, async () => {
    const disk = await providerDisk(stateDir);
    const status = await readSetupStatus(pool, productId, environment, signal);
    let state = await disk.read();
    if (!state) {
      if (status.stepCount !== 0)
        throw new Error("Documents provider state is missing beside an existing setup journal");
      state = newProviderState(fingerprint);
      await disk.write(state);
    }
    validateProviderState(state, fingerprint);
    if ((status.stepCount !== 0) !== state.setupStarted)
      throw new Error("Documents provider state and setup journal do not agree");
    if (
      state.config &&
      (status.steps.length !== 4 || status.steps.some((step) => step.state !== "confirmed"))
    )
      throw new Error("Documents configuration has no complete setup journal");
    const save = () => disk.write(state);
    const organizationId = state.organization.id;
    if (state.organization.phase === "unstarted" && (await zitadel.findOrganizationByName()))
      throw new Error("A Documents organization exists without a matching seed receipt");
    await ensureProviderEntry(
      state.organization,
      () => zitadel.findOrganization(organizationId),
      () => zitadel.createOrganization(organizationId),
      (organization) => zitadel.verifyOrganization(organization, organizationId),
      save,
      signal,
    );
    const zitadelAPIAudience = await zitadel.apiAudience();
    if (state.zitadelAPIAudience !== null && state.zitadelAPIAudience !== zitadelAPIAudience)
      throw new Error("The ZITADEL API audience changed for Documents");
    if (!state.setupStarted) {
      state.zitadelAPIAudience = zitadelAPIAudience;
      state.setupStarted = true;
      await save();
    }
    const { web: config } = await setupProduct(
      pool,
      {
        productId,
        environment,
        issuer,
        openfgaUrl,
        organizationId,
        projectName,
        transportProfile: "loopback",
      },
      manifestJSON,
      {
        zitadelToken: admin(),
        openfgaToken: openfgaKey,
        async saveSecret(applicationId, clientId, secret, operation) {
          operation.throwIfAborted();
          if (state.client) throw new Error("Documents client secret is already recorded");
          state.client = { applicationId, clientId, secret };
          await save();
        },
        async hasSecret(applicationId, clientId, operation) {
          operation.throwIfAborted();
          return (
            state.client?.applicationId === applicationId && state.client.clientId === clientId
          );
        },
      },
      signal,
    );
    if (
      !state.client ||
      state.client.clientId !== config.clientId ||
      (state.config && !isDeepStrictEqual(state.config, config))
    )
      throw new Error("Documents setup no longer matches its recorded client or deployment");
    await zitadel.verifyClient(state.client);
    if (!state.config) {
      state.config = config;
      await save();
    }
    for (const name of roles) {
      const user = state.users[name];
      await ensureProviderEntry(
        user,
        () => zitadel.findUser(user.id),
        () => zitadel.createUser(organizationId, name, user),
        (observed) => {
          user.identifier = zitadel.verifyUser(observed, organizationId, name, user);
        },
        save,
        signal,
      );
      await zitadel.verifyPassword(organizationId, user);
    }
    await zitadel.verifyRoster(
      organizationId,
      roles.map((role) => state.users[role].id),
    );
    return {
      config,
      clientSecret: state.client.secret,
      zitadelAPIAudience,
      users: Object.fromEntries(
        roles.map((name) => {
          const { id, identifier, password } = state.users[name];
          return [name, { id, identifier, password }];
        }),
      ),
    };
  });
}
