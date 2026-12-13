import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "node:crypto";
import { chmod, mkdtemp, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  newProviderState,
  providerDisk,
  validateProviderState,
  withProviderLock,
} from "./provider-state.mjs";
import { systemCredential } from "./provider-zitadel.mjs";
import { provision } from "./provision.mjs";

test("Documents provider receipts survive reload and refuse drift or exposed storage", async () => {
  const home = await mkdtemp(join(tmpdir(), "heimdall-documents-state-"));
  try {
    const disk = await providerDisk(home);
    assert.equal(await disk.read(), null);
    const initial = newProviderState("test-plan");
    initial.organization.phase = "dispatched";
    await disk.write(initial);
    const stateFile = join(home, ".env.documents-provider.json");
    assert.equal((await stat(stateFile)).mode & 0o777, 0o600);
    const resumed = await (await providerDisk(home)).read();
    assert.deepEqual(resumed, initial);
    validateProviderState(resumed, "test-plan");
    assert.throws(() => validateProviderState(resumed, "changed-plan"), /does not match/);
    resumed.users.reader.id = resumed.users.owner.id;
    assert.throws(() => validateProviderState(resumed, "test-plan"), /does not match/);
    await chmod(stateFile, 0o644);
    await assert.rejects(disk.read(), /private files/);
    await rm(stateFile);
    await symlink("missing-provider-state", stateFile);
    await assert.rejects(disk.read(), /Cannot safely open/);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("Documents provider locking closes the connection on failures", async () => {
  for (const locked of [true, false]) {
    let released = false;
    let ran = false;
    const pool = {
      async connect() {
        return {
          async query() {
            return { rows: [{ locked }] };
          },
          release(destroy) {
            assert.equal(destroy, true);
            released = true;
          },
        };
      },
    };
    await assert.rejects(
      withProviderLock(pool, AbortSignal.timeout(5000), async () => {
        ran = true;
        throw new Error("seed failed");
      }),
      locked ? /seed failed/ : /Another Documents seed/,
    );
    assert.equal(ran, locked);
    assert.equal(released, true);
  }
});

test("Documents system JWTs bind the configured account and loopback issuer for three minutes", () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  const issuer = "http://127.0.0.1:8088";
  const name = "login-client";
  assert.throws(() => systemCredential("https://provider.example.invalid", name, pem));
  assert.throws(() => systemCredential(issuer, "foreign-account", pem));
  const credential = systemCredential(issuer, name, pem);
  const [header, payload, signature] = credential().split(".");
  assert(
    verify(
      "RSA-SHA256",
      Buffer.from(header + "." + payload),
      publicKey,
      Buffer.from(signature, "base64url"),
    ),
  );
  assert.deepEqual(JSON.parse(Buffer.from(header, "base64url")), {
    alg: "RS256",
    typ: "JWT",
    kid: name,
  });
  const { aud, iss, sub, iat, exp } = JSON.parse(Buffer.from(payload, "base64url"));
  assert.deepEqual(
    { aud, iss, sub, lifetime: exp - iat },
    { aud: issuer, iss: name, sub: name, lifetime: 180 },
  );
});

test("Documents provisioning refuses foreign endpoints before opening operator state", async () => {
  const local = {
    stateDir: "not-opened",
    issuer: "http://127.0.0.1:8088",
    openfgaUrl: "http://127.0.0.1:8089",
    openfgaKey: "test-only",
    manifest: {
      productId: "documents",
      clients: {
        web: { transportProfile: "loopback", redirectUris: ["http://127.0.0.1:18116/callback"] },
      },
    },
    signal: AbortSignal.timeout(5000),
    pool: {
      connect() {
        assert.fail("Unexpected operator connection");
      },
    },
  };
  for (const drift of [
    { issuer: "http://localhost:8088" },
    { openfgaUrl: "http://127.0.0.1:8089/foreign" },
    { manifest: { ...local.manifest, productId: "ledger" } },
  ]) {
    await assert.rejects(provision({ ...local, ...drift }), /pinned loopback deployment/);
  }
});
