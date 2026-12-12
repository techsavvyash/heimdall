import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { activate, withIdentityLab, openPair, login, clients, matrix } from "./lab.mjs";

import { admissions } from "./admissions.mjs";
import { qualifyTimeouts, timeouts } from "./timeout.mjs";
import { cutoffs } from "./cutoffs.mjs";
import { qualifyImmediateCutoffs, qualifyScopedCutoffs } from "./cutoff-evidence.mjs";
import { evidence } from "../acceptance/evidence.mjs";
import { identityObserver } from "./evidence.mjs";

async function audit({ sql, users, options }) {
  const { rows } = await sql.query(`SELECT e.event,d.event_id AS queued FROM heimdall.audit_events e
    LEFT JOIN heimdall.audit_deliveries d ON (e.product_id,e.environment,e.event_id)=(d.product_id,d.environment,d.event_id)
      AND d.sink_id='siem'`);
  assert(rows.length > 0);
  const actions = new Set();
  for (const { event, queued } of rows) {
    const serialized = Buffer.from(event.payload, "base64url").toString();
    const e = JSON.parse(serialized);
    assert(queued === e.eventId, "Missing SIEM outbox entry");
    assert(
      e.productId === options.config.productId && e.environment === options.config.environment,
    );
    assert(
      [
        options.loginToken,
        options.clientSecret,
        ...Object.values(users).map((u) => u.password),
      ].every((s) => s && !serialized.includes(s)),
      "Unexpected secret in an audit record",
    );
    actions.add(e.action + "." + e.outcome);
  }
  for (const check of [
    "membership.list.allow",
    "membership.list.deny",
    "membership.list.invalid",
    "membership.list.unavailable",
    "membership.assign_roles.allow",
    "membership.remove_member.allow",
    "enrollment.invitation_only.allow",
    "enrollment.invitation_only.deny",
    "enrollment.verified_domain.deny",
    "enrollment.verified_domain.allow",
    "enrollment.public.allow",
    "invoice.read.allow",
    "invoice.read.deny",
    "invoice.read.unavailable",
    "sessions.revoke.allow",
    "sessions.revoke_all.allow",
    "sessions.revoke_by_client.deny",
    "sessions.revoke_by_client.allow",
  ])
    assert(actions.has(check), "Missing audit decision " + check);
}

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
const evidencePath = !processMode && process.env.HEIMDALL_HUMAN_EVIDENCE;
const observations = evidencePath ? evidence() : undefined;
const identityProof = { pairs: [], profiles: clients, checks: 0 };
let stage = "setup";
const report = (mark) => {
  if (mark === "checked") identityProof.checks++;
  else stage = mark;
};
try {
  await withIdentityLab(
    processMode,
    report,
    async (lab) => {
      await activate(lab);
      if (observations) await lab.db.installProduct();
      report("identity");
      for (const pair of matrix) {
        await openPair(
          lab,
          pair,
          async (a, b) => {
            const record = identityObserver(observations, lab, a, b);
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
            report("admissions");
            const subjects = await admissions(lab, a, b, record);
            report("timeouts");
            const cli = record
              ? await qualifyTimeouts(lab, a, b, subjects, record)
              : await timeouts(lab, a, b, subjects);
            report("cutoffs");
            if (record) {
              await qualifyScopedCutoffs(lab, a, b, subjects.credential, record);
              await qualifyImmediateCutoffs(lab, a, b, subjects, record);
            } else {
              await cutoffs(lab, a, b, { ...subjects, cli });
            }
            report("identity");
          },
          observations
            ? { ...lab.options, directoryDisplayPermission: "invoice.approve" }
            : lab.options,
        );
        identityProof.pairs.push(pair.join("-"));
      }
      report("audit");
      await audit(lab);
      report("cleanup");
    },
    { signal: AbortSignal.timeout(900000) },
  );
  if (observations) identityProof.observations = observations.finish(evidencePath, 228);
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
