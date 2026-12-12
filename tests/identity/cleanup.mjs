import assert from "node:assert/strict";
import { activate, login, openPair, withIdentityLab } from "./lab.mjs";

const args = process.argv.slice(2);
const processMode = args.length === 1 && args[0] === "--process";
assert(args.length === 0 || processMode, "Usage: node tests/identity/cleanup.mjs [--process]");

let stage = "cutover";
try {
  await withIdentityLab(
    processMode,
    () => {},
    async (lab) => {
      await activate(lab);
      for (const pair of [
        ["ts", "go"],
        ["go", "ts"],
      ]) {
        await openPair(lab, pair, async (a, b) => {
          stage = "operator sign-in";
          const { credential } = await login(lab, a, b);
          for (const profile of ["browser", "native", "cli"]) {
            stage = profile + " sign-in";
            const options = { actor: "reader", user: lab.users.reader, profile };
            const lost = (await login(lab, a, b, options)).credential;
            const sibling = (await login(lab, a, b, options)).credential;
            const target = lost.clientId;
            stage = profile + " maintenance authorization";
            await b.call("retryProviderCleanup", { actor: "reader", target }, "forbidden");
            stage = profile + " scoped revocation";
            const request = {
              actor: "operator",
              target: lost.sessionId,
              key: `cleanup-${a.language}-${profile}`,
            };
            await a.call("authenticate", { credential, actor: "operator" });
            const cut = await a.call("revoke", request);
            assert.equal(cut.status, "confirmed");
            assert.equal(cut.providerCleanup, "confirmed");
            await b.call("refresh", { credential: lost }, "unauthenticated");
            await b.call("refresh", { credential: sibling });
            stage = profile + " fresh sign-in";
            const fresh = (await login(lab, a, b, options)).credential;
            stage = profile + " cutoff replay";
            await b.call("authenticate", { credential, actor: "operator" });
            assert.deepEqual(await b.call("revoke", request), { ...cut, replayed: true });
            stage = profile + " maintenance retry";
            const cleanup = await b.call("retryProviderCleanup", { actor: "operator", target });
            assert.equal(cleanup.providerCleanup, "confirmed");
            stage = profile + " fresh grant refresh";
            await a.call("refresh", { credential: fresh });
          }
        });
      }
    },
  );
  console.log(
    "Provider cleanup confirmed for browser, native and CLI across TS Promise, Effect and Go",
  );
} catch (error) {
  const category =
    typeof error?.actual === "string" &&
    [
      "unauthenticated",
      "unavailable",
      "forbidden",
      "conflict",
      "invalid_argument",
      "unexpected",
      "pending",
      "unknown",
    ].includes(error.actual)
      ? " (" + error.actual + ")"
      : "";
  console.error("Provider cleanup proof failed during " + stage + category);
  process.exitCode = 1;
}
