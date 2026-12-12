// Simulate a slow step *between* SDK operations, outside provider deadlines.
// Keep the real SDK, credentials, issuer, graph, session store and journal.
import assert from "node:assert/strict";
import { mock } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import * as application from "../../examples/ledger/documents/client.mjs";
import { launch } from "../../examples/ledger/documents/commands.mjs";
import { withDemoDatabase } from "../../examples/ledger/documents/database.mjs";

let logins = 0;
const boundary = mock.module(
  new URL("../../examples/ledger/documents/client.mjs", import.meta.url),
  {
    namedExports: {
      ...application,
      async createDemoClient(...args) {
        const client = await application.createDemoClient(...args);
        const signIn = client.signIn;
        return {
          ...client,
          signIn: {
            ...signIn,
            async begin(...request) {
              // Complete the first sign-in and onboarding, then outlive the
              // authenticated owner's five-second request window.
              if (++logins === 2) await delay(5100);
              return signIn.begin(...request);
            },
          },
        };
      },
    },
  },
);

try {
  await launch(withDemoDatabase, ["seed"]);
  assert.equal(logins, 3);
  console.log("Seed passed across the owner request freshness boundary");
} finally {
  boundary.restore();
}
