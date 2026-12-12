import { randomBytes, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rename, rm } from "node:fs/promises";
import { join } from "node:path";

export const roles = ["owner", "reader", "publisher"];
export const providerId = (value) =>
  typeof value === "string" && /^[A-Za-z0-9_-]{1,128}(?![\s\S])/.test(value);
const phases = new Set(["unstarted", "dispatched", "confirmed"]);
const fileName = ".env.documents-provider.json";
const lock = "hashtext('heimdall.documents.demo'),hashtext('provider-seed-v1')";

export async function withProviderLock(pool, signal, run) {
  signal.throwIfAborted();
  const client = await pool.connect();
  try {
    const { rows } = await client.query(`SELECT pg_try_advisory_lock(${lock}) AS locked`);
    if (!rows[0]?.locked) throw new Error("Another Documents seed owns the provider setup lock");
    signal.throwIfAborted();
    return await run();
  } finally {
    // Closing the dedicated lock connection also releases the lock after an
    // exception. PostgreSQL drops the lock if the seed process exits abruptly.
    client.release(true);
  }
}

function verifyPermissions(stats, mode, isType) {
  if (!isType || (stats.mode & 0o777) !== mode || stats.uid !== process.getuid())
    throw new Error("Documents provider state requires private files owned by the current user");
}

export async function providerDisk(directory) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const folder = await lstat(directory);
  verifyPermissions(folder, 0o700, folder.isDirectory());
  const path = join(directory, fileName);
  return {
    async read() {
      let file;
      try {
        file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      } catch (error) {
        if (error.code === "ENOENT") return null;
        throw new Error("Cannot safely open Documents provider state");
      }
      try {
        const stats = await file.stat();
        verifyPermissions(stats, 0o600, stats.isFile() && stats.nlink === 1 && stats.size < 65_536);
        try {
          const state = JSON.parse(await file.readFile("utf8"));
          if (!state || typeof state !== "object" || Array.isArray(state)) throw new Error();
          return state;
        } catch {
          throw new Error("Documents provider state is invalid");
        }
      } finally {
        await file.close();
      }
    },
    async write(value) {
      const temporary = join(directory, fileName + "." + randomUUID() + ".tmp");
      const file = await open(temporary, "wx", 0o600);
      try {
        try {
          await file.writeFile(JSON.stringify(value) + "\n", "utf8");
          await file.sync();
        } finally {
          await file.close();
        }
        await rename(temporary, path);
        const parent = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY);
        try {
          await parent.sync();
        } finally {
          await parent.close();
        }
      } finally {
        await rm(temporary, { force: true });
      }
    },
  };
}

export function newProviderState(fingerprint) {
  return {
    version: 1,
    fingerprint,
    organization: { id: randomUUID(), phase: "unstarted" },
    users: Object.fromEntries(
      roles.map((role) => [
        role,
        {
          id: randomUUID(),
          phase: "unstarted",
          identifier: null,
          password: "Demo-Aa1!" + randomBytes(32).toString("base64url"),
        },
      ]),
    ),
    setupStarted: false,
    client: null,
    config: null,
    zitadelAPIAudience: null,
  };
}

export function validateProviderState(state, fingerprint) {
  const { organization, users, setupStarted, client, config, zitadelAPIAudience } = state ?? {};
  if (
    state?.version !== 1 ||
    state.fingerprint !== fingerprint ||
    !providerId(organization?.id) ||
    !phases.has(organization.phase) ||
    !users ||
    Object.keys(users).length !== roles.length ||
    roles.some((name) => {
      const user = users[name];
      return (
        !providerId(user?.id) ||
        !phases.has(user.phase) ||
        typeof user.password !== "string" ||
        !/^Demo-Aa1![A-Za-z0-9_-]{43}(?![\s\S])/.test(user.password) ||
        (user.phase === "confirmed"
          ? !(typeof user.identifier === "string" && user.identifier.length > 0)
          : user.identifier !== null)
      );
    }) ||
    new Set([organization.id, ...roles.map((role) => users[role].id)]).size !== roles.length + 1 ||
    typeof setupStarted !== "boolean" ||
    (setupStarted
      ? organization.phase !== "confirmed" || !providerId(zitadelAPIAudience)
      : zitadelAPIAudience !== null) ||
    (config === null && roles.some((role) => users[role].phase !== "unstarted")) ||
    (client !== null &&
      (!setupStarted ||
        !providerId(client?.applicationId) ||
        !(typeof client.clientId === "string" && client.clientId.length > 0) ||
        !(
          typeof client.secret === "string" &&
          client.secret.length > 0 &&
          client.secret.length <= 4096
        ))) ||
    (config !== null && (!client || config?.clientId !== client.clientId))
  )
    throw new Error("Documents provider state does not match the requested deployment");
}
