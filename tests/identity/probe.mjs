import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { activate, withIdentityLab, openPair, login, clients, matrix } from "./lab.mjs";

async function upstreamCutoff(lab, a, b) {
  const sessions = async () => {
    const data = await lab.f.api(
      "POST",
      "/v2/sessions/search",
      { query: { limit: 100, asc: false } },
      lab.stack.loginToken,
    );
    return new Set(
      data.sessions?.filter((s) => s.factors.user.id === lab.users.visitor.id).map((s) => s.id),
    );
  };
  const before = await sessions();
  const { credential } = await login(lab, a, b, { actor: "remote", user: lab.users.visitor });
  let ids = [];
  for (let i = 0; i < 50; i++) {
    ids = [...(await sessions())].filter((id) => !before.has(id));
    if (ids.length) break;
    await delay(100);
  }
  assert.equal(ids.length, 1, "matched exact disposable login");
  await lab.f.deleteSession({ sessionId: ids[0] });
  if (a.language === "ts")
    await a.call("authenticate", { actor: "removed", credential }, "unauthenticated");
  await b.call("refresh", { credential }, "unauthenticated");
  await b.call("authenticate", { actor: "removed", credential }, "unauthenticated");
}

const processMode = process.argv[2] === "--process";
const identityProof = { pairs: [], profiles: clients, checks: 0 };
let stage = "setup";
const report = (mark) => {
  if (mark === "checked") identityProof.checks++;
  else stage = mark;
};
try {
  await withIdentityLab(processMode, report, async (lab) => {
    await activate(lab);
    report("identity");
    for (const pair of matrix) {
      await openPair(lab, pair, async (a, b) => {
        await a.call("verify", { raw: lab.raw }, "unauthenticated");
        await upstreamCutoff(lab, a, b);
        for (const profile of clients) {
          const { credential, finish } = await login(lab, a, b, { profile });
          await b.call("advance", finish, "unauthenticated");
          await b.call("authenticate", { actor: "operator", credential });
          const page = await b.call("list", {
            actor: "operator",
            target: lab.users.operator.id,
            page: { limit: 100 },
          });
          assert(page.sessions.some((s) => s.sessionId === credential.sessionId));
          const refreshed = await a.call("refresh", { credential });
          assert(refreshed.sessionId === credential.sessionId);
          await b.call("authenticate", { actor: "operator", credential: refreshed });
          const rev = await b.call("revoke", {
            actor: "operator",
            target: credential.sessionId,
            key: randomUUID(),
          });
          assert.equal(rev.status, "confirmed");
          await a.call("authenticate", { actor: "old", credential }, "unauthenticated");
          await a.call("refresh", { credential }, "unauthenticated");
        }
      });
      identityProof.pairs.push(pair.join("-"));
    }
    report("cleanup");
  });
  console.log(JSON.stringify({ identityProof }));
} catch (error) {
  console.error("Identity qualification failed at " + stage);
  if (!processMode) {
    console.error(error.name, error.code ?? "-", identityProof.checks);
    console.error(
      error.stack
        ?.split("\n")
        .filter((line) => line.trim().startsWith("at "))
        .slice(0, 6)
        .join("\n"),
    );
    if (
      error.code === "ERR_ASSERTION" &&
      (error.message.includes("result category") || error.message.includes("worker ended"))
    )
      console.error(error.message.slice(0, 116));
  }
  process.exitCode = 1;
}
