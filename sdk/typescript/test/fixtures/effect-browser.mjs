// A second backend loads only public package entry points. The application
// that established the browser session runs unchanged in another process.
import assert from "node:assert/strict";
import { Effect } from "effect";
import { Pool } from "pg";
import { Heimdall } from "@techsavvyash/heimdall-sdk/effect";
import { createManagedPostgresStorage } from "@techsavvyash/heimdall-sdk/postgres";

export async function verifyBrowser({
  configJSON,
  manifestJSON,
  policyVersion,
  credentials,
  cookie,
  sessionOptions,
  databaseURL,
  keyId,
  key,
  expected,
  loggedOut,
}) {
  const { productId, environment } = JSON.parse(configJSON);
  const pool = new Pool({ connectionString: databaseURL, max: 4, connectionTimeoutMillis: 5000 });
  try {
    const layer = Heimdall.layer(configJSON, manifestJSON, {
      policyVersion,
      credentials,
      storage: createManagedPostgresStorage(pool, {
        productId,
        environment,
        auditSinks: [],
        sessions: { keyUsagePool: pool, activeKeyId: keyId, keys: { [keyId]: key } },
      }),
    });
    const check = Effect.gen(function* () {
      const client = yield* Heimdall;
      const sessions = yield* client.createSessions(sessionOptions);
      const verify = sessions.authenticate(
        new Request(new URL("/workspaces", sessionOptions.callbackUrl), {
          headers: { cookie },
          signal: AbortSignal.timeout(10000),
        }),
      );
      if (loggedOut) {
        const failure = yield* Effect.flip(verify);
        assert.equal(failure.code, "unauthenticated");
        return;
      }
      const actor = yield* verify;
      assert(actor.subject === expected.subject, "Effect read another actor");
      const allowed = yield* client.tenant(expected.workspace);
      const denied = yield* client.tenant(expected.other);
      assert.deepEqual(yield* allowed.roles(actor), [expected.role]);
      yield* allowed.require(actor, expected.permission);
      assert.equal(yield* denied.can(actor, expected.permission), false);
      const failure = yield* Effect.flip(denied.require(actor, expected.permission));
      assert.equal(failure.code, "forbidden");
    });
    await Effect.runPromise(Effect.provide(check, layer));
  } finally {
    await pool.end();
  }
}
