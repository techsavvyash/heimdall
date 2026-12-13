import { randomBytes } from "node:crypto";
import { createDemoClient, demoOrigin } from "./client.mjs";

const workspaceName = "Documents";
const workspaceKey = "documents-development-workspace-v1";
const roles = ["owner", "reader", "publisher"];
const permissions = ["document.read", "document.publish"];

function checkSettings(settings, users) {
  const ids = roles.map((role) => users[role]?.id);
  if (
    ids.some((id) => typeof id !== "string" || !id) ||
    new Set(ids).size !== roles.length ||
    settings.manifest.ownerRole !== "owner" ||
    roles.some((role) => !Object.hasOwn(settings.manifest.roles, role)) ||
    permissions.some((permission) => !settings.manifest.permissions.includes(permission)) ||
    (settings.workspaceId !== undefined &&
      (typeof settings.workspaceId !== "string" ||
        !/^[A-Za-z0-9_-]{1,128}(?![\s\S])/.test(settings.workspaceId)))
  )
    throw new Error("Invalid Documents seed settings");
}

async function signIn(client, clientId, user, signal) {
  const browserBinding = randomBytes(32).toString("base64url");
  const binding = { browserBinding, clientId };
  const call = { signal };
  const challenge = await client.signIn.begin(
    { ...binding, intent: "sign-in", method: "password" },
    call,
  );
  if (challenge.kind !== "challenge" || challenge.step !== "password")
    throw new Error("Documents seed did not receive a password challenge");
  const next = await client.signIn.advance(
    {
      ...binding,
      ref: challenge.ref,
      step: "password",
      identifier: user.identifier,
      password: user.password,
    },
    call,
  );
  if (next.kind !== "redirect" || next.step !== "callback")
    throw new Error("Documents seed did not receive a callback");
  const url = URL.parse(next.url);
  if (
    !url ||
    url.origin !== demoOrigin ||
    url.pathname !== "/callback" ||
    url.username ||
    url.password ||
    url.hash
  )
    throw new Error("Documents seed received an unexpected callback");
  const completed = await client.signIn.advance(
    { ...binding, ref: next.ref, step: "callback", callbackUrl: next.url },
    call,
  );
  if (completed.kind !== "completed") throw new Error("Documents seed did not complete sign-in");
  return completed.session;
}

async function withSession(client, settings, user, signal, use) {
  const { issuer, clientId } = settings.config;
  const subject = user.id;
  const session = await signIn(client, clientId, user, signal);
  const credential = { handle: session.handle, clientId };
  async function authenticateActor() {
    const actor = await client.authenticate(credential, { signal });
    if (actor.issuer !== issuer || actor.subject !== subject)
      throw new Error("Documents seed authenticated an unexpected account");
    return actor;
  }

  let outcome;
  try {
    outcome = { value: await use(authenticateActor) };
  } catch (error) {
    outcome = { error };
  }
  try {
    // Reauthenticate with a separate budget even when the seed was cancelled.
    const cleanup = AbortSignal.timeout(15_000);
    const actor = await client.authenticate(credential, { signal: cleanup });
    await client.sessions.revoke(actor, session.sessionId, {
      signal: cleanup,
      idempotencyKey: "documents-seed-revoke-" + session.sessionId,
    });
  } catch {
    const message = "Documents could not confirm revocation of a seed session";
    if ("error" in outcome) throw new AggregateError([outcome.error, new Error(message)], message);
    throw new Error(message);
  }
  if ("error" in outcome) throw outcome.error;
  return outcome.value;
}

function operatorClient(settings, pool, owner, signal) {
  return createDemoClient(settings, pool, {
    signal,
    async authorizeWorkspaceCreation(actor, workspace) {
      return (
        settings.workspaceId === undefined &&
        workspace.name === workspaceName &&
        actor.issuer === settings.config.issuer &&
        actor.subject === owner.id
      );
    },
  });
}

async function workspaceReceipt(client, settings, authenticateOwner, signal) {
  const call = { signal };
  let status = await client.onboarding.create(
    await authenticateOwner(),
    { name: workspaceName, idempotencyKey: workspaceKey },
    call,
  );
  if (
    settings.workspaceId === undefined &&
    status.status === "pending" &&
    status.reason !== "recovery_required"
  )
    status = await client.onboarding.resume(await authenticateOwner(), status.operationId, call);
  if (status.status !== "active")
    throw new Error(
      "Documents workspace creation is unconfirmed. Inspect its managed operation before retrying.",
    );
  if (settings.workspaceId !== undefined && status.workspaceId !== settings.workspaceId)
    throw new Error("Documents workspace ID has drifted from its original creation receipt");
  return status.workspaceId;
}

async function identityFor(authenticateActor) {
  const { issuer, subject } = await authenticateActor();
  return { issuer, subject };
}

async function checkRole(settings, tenant, authenticateActor, role, signal) {
  const call = { signal };
  const assigned = await tenant.roles(await authenticateActor(), call);
  if (assigned.length !== (role ? 1 : 0) || (role && assigned[0] !== role))
    throw new Error("Documents workspace role grants have drifted");
  const granted = role ? settings.manifest.roles[role] : [];
  const decisions = await tenant.checkPermissions(await authenticateActor(), permissions, call);
  if (
    decisions.length !== permissions.length ||
    decisions.some(
      ({ permission, allowed }, i) =>
        permission !== permissions[i] || allowed !== granted.includes(permission),
    )
  )
    throw new Error("Documents workspace permissions have drifted");
}

function requireConfirmed(receipt, workspaceId) {
  if (receipt.status !== "confirmed" || receipt.workspaceId !== workspaceId)
    throw new Error(
      "Documents membership change is unconfirmed. Inspect its managed operation before retrying.",
    );
}

/** Provision the development workspace once or verify its existing grants. */
export async function seedWorkspace(settings, pool, users, signal) {
  checkSettings(settings, users);
  const client = await operatorClient(settings, pool, users.owner, signal);
  return withSession(client, settings, users.owner, signal, async (authenticateOwner) => {
    const workspaceId = await workspaceReceipt(client, settings, authenticateOwner, signal);
    const tenant = client.tenant(workspaceId);
    return withSession(client, settings, users.reader, signal, (authenticateReader) =>
      withSession(client, settings, users.publisher, signal, async (authenticatePublisher) => {
        const authenticate = {
          owner: authenticateOwner,
          reader: authenticateReader,
          publisher: authenticatePublisher,
        };
        if (settings.workspaceId === undefined) {
          const targets = {
            reader: await identityFor(authenticateReader),
            publisher: await identityFor(authenticatePublisher),
          };
          for (const role of ["reader", "publisher"]) {
            const receipt = await tenant.memberships.add(
              await authenticateOwner(),
              {
                target: targets[role],
                roles: [role],
                idempotencyKey: "documents-development-member-" + role + "-v1",
              },
              { signal },
            );
            requireConfirmed(receipt, workspaceId);
          }
        }
        for (const role of roles)
          await checkRole(settings, tenant, authenticate[role], role, signal);
        return { workspaceId };
      }),
    );
  });
}

/**
 * Apply one explicit reader removal or restoration using the caller's operation key.
 */
export async function setReader(settings, pool, users, enabled, operationId, signal) {
  checkSettings(settings, users);
  if (
    settings.workspaceId === undefined ||
    typeof enabled !== "boolean" ||
    typeof operationId !== "string" ||
    !operationId
  )
    throw new Error(
      "Documents reader change requires an initialized workspace and an operation key",
    );
  const client = await operatorClient(settings, pool, users.owner, signal);
  return withSession(client, settings, users.owner, signal, async (authenticateOwner) => {
    const workspaceId = await workspaceReceipt(client, settings, authenticateOwner, signal);
    const tenant = client.tenant(workspaceId);
    await checkRole(settings, tenant, authenticateOwner, "owner", signal);
    return withSession(client, settings, users.reader, signal, async (authenticateReader) => {
      const input = {
        target: await identityFor(authenticateReader),
        idempotencyKey: operationId,
      };
      const owner = await authenticateOwner();
      const receipt = enabled
        ? await tenant.memberships.add(owner, { ...input, roles: ["reader"] }, { signal })
        : await tenant.memberships.remove(
            owner,
            { ...input, expectedDirectRoles: ["reader"] },
            { signal },
          );
      requireConfirmed(receipt, workspaceId);
      await checkRole(settings, tenant, authenticateReader, enabled ? "reader" : undefined, signal);
      return receipt;
    });
  });
}
