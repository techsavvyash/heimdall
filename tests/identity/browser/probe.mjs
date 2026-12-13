import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { activate, matrix, openPair, withIdentityLab } from "../lab.mjs";
import {
  authenticate,
  deviceRefusals,
  expiry,
  negativeCallbacks,
  positive,
  singleLogin,
} from "./callbacks.mjs";
import { deviceStorage } from "./device.mjs";
import { disabled, emailAccount, enableRegistration, phoneEnrollment } from "./enrollment.mjs";
import { rotateAndLogout } from "./rotation.mjs";
import { withProductBrowser } from "./screen.mjs";
import { identityObserver } from "../evidence.mjs";
import { evidence } from "../../acceptance/evidence.mjs";

const evidencePath = process.env.HEIMDALL_BROWSER_EVIDENCE;
const observations = evidencePath ? evidence() : undefined;

async function testEachSDK(lab, product, worker, store, record) {
  const sessions = new Map();
  for (const client of lab.options.clients) {
    await disabled(lab, product, worker, worker, client, record);
    await phoneEnrollment(lab, worker, worker, client, record);
    // The positive native sign-in then uses the same configured issuer and S256 mechanism.
    await deviceRefusals(lab, product, worker, worker, client, record);
    sessions.set(client.profile, await singleLogin(lab, product, worker, client, store, record));
  }
  const cli = sessions.get("cli");
  for (const profile of ["browser", "native"]) {
    assert.notEqual(cli.clientId, sessions.get(profile).clientId);
    assert.notEqual(cli.sessionId, sessions.get(profile).sessionId);
  }
  record(
    "I8",
    "separate-cli-session",
    "cli",
    "authenticated",
    ["distinct-client", "distinct-family"],
    { operationId: cli.sessionId },
  );
}

let stage = "start";
try {
  await withIdentityLab(
    false,
    (event) => {
      if (event !== "checked") stage = event;
    },
    async (lab) => {
      await activate(lab);
      stage = "Chromium and product callbacks";
      await withProductBrowser(lab, async (product) => {
        stage = "issuer registration configuration";
        const options = await enableRegistration(lab, product.origin);
        for (const pair of matrix) {
          const label = pair
            .map((language, i) => (language === "ts" ? (i ? "Effect" : "Promise") : "Go"))
            .join(" to ");
          stage = label + " startup";
          await openPair(
            lab,
            pair,
            async (a, b) => {
              const sessions = [];
              const store = await deviceStorage(product.root, ["native", "cli"]);
              const record = identityObserver(observations, lab, a, b);
              if (observations && a.language === b.language) {
                stage = label + " single SDK cases";
                await testEachSDK(lab, product, a, store, identityObserver(observations, lab, a));
              }
              for (const client of lab.options.clients) {
                stage = label + " " + client.profile + " disabled factors";
                await disabled(lab, product, a, b, client);
                stage = label + " " + client.profile + " callback refusal and cancellation";
                await negativeCallbacks(lab, product, a, b, client, record);
                stage = label + " " + client.profile + " custom login and replay";
                sessions.push({
                  profile: client.profile,
                  session: await positive(lab, product, a, b, client, undefined, undefined, record),
                });
              }
              stage = label + " managed workspace";
              await authenticate(lab, b, sessions[0].session, lab.users.operator);
              const created = await b.call("create", {
                actor: "operator",
                name: "Identity Browser Test",
                key: randomUUID(),
              });
              assert.equal(created.status, "active", "Managed workspace was not activated");
              stage = label + " device refresh and logout";
              await rotateAndLogout(lab, a, b, store, sessions, created.workspaceId, record);
              stage = label + " public email account and recovery";
              await emailAccount(lab, product, a, b, created.workspaceId, record);
            },
            options,
          );
          stage = label + " durable flow expiry";
          await openPair(
            lab,
            pair,
            (a, b) => expiry(lab, product, a, b, identityObserver(observations, lab, a, b)),
            {
              ...options,
              flowLifetimeMs: 1500,
            },
          );
          console.log(
            label +
              " passed browser, native and CLI login, refusal, expiry, device logout, email signup and recovery",
          );
        }
      });
    },
  );
  if (observations)
    console.log(JSON.stringify({ browserObservations: observations.finish(evidencePath, 124) }));
} catch (error) {
  // Browser, SQL and provider errors may attach URLs, credentials and payloads.
  // Emit only fixed stage labels, safe categories and local source locations.
  const lines = String(error.stack ?? "")
    .split("\n")
    .map((line) => /^\s*at .*tests\/identity\/browser\/(\w+\.mjs:\d+:\d+)\)?$/.exec(line)?.[1])
    .filter(Boolean);
  const workerErrors = [
    "audit_unavailable",
    "cancelled",
    "conflict",
    "forbidden",
    "invalid_argument",
    "outcome_unknown",
    "unauthenticated",
    "unavailable",
    "unexpected",
    "invalid_credentials",
    "retryable",
  ];
  const timedOut = /^(ts|go) worker ended or timed out at [a-z]+$/i.test(error.message ?? "");
  const reason = timedOut
    ? "worker exited or timed out"
    : workerErrors.includes(error.actual)
      ? error.actual
      : error.code === "ERR_ASSERTION"
        ? "assertion failed"
        : "operation failed";
  console.error("Identity browser probe " + reason + " during " + stage);
  for (const line of lines) console.error("  " + line);
  process.exitCode = 1;
}
