import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { authorityOptions, read } from "./authority-host.mjs";
import { login } from "./lab.mjs";

export async function outageProbe(ctx, proof, profile, who) {
  const { a, b } = ctx;
  const actor = "outage-" + profile;
  const table =
    profile === "delegated" ? "heimdall_delegation.records" : "heimdall_bindings.barriers";
  await proof.dispatch(who, read, { p: a });
  await b.call(who.execution ? "task.authenticate" : "authenticate", { actor, ...who });
  await proof.dispatch({ actor }, read);
  const attempt = await proof.withOutage(table, async () => {
    const cached = await proof.dispatch({ actor }, read, { expected: "unavailable" });
    await proof.dispatch(who, read, { expected: "unavailable" });
    return cached;
  });
  await proof.dispatch(who, read);
  proof.record("I6", "revocation-store-outage", {
    profile,
    operationId: attempt.operationId,
    outcome: "unavailable",
    observations: ["no-protected-write", "no-cached-allow"],
  });
}

export async function firstAfterCommit(proof, profile, who, commit, durable) {
  await proof.dispatch(who, read);
  const result = await commit();
  // The next request starts directly after the writer's response. Read the
  // persisted receipt after it, so polling the cutoff cannot hide staleness.
  const first = await proof.dispatch(who, read, { expected: "unauthenticated" });
  assert.equal(result.status, "confirmed");
  const receiptId = await durable(result);
  proof.record("I6", "first-post-commit-request", {
    profile,
    operationId: first.operationId,
    outcome: "unauthenticated",
    observations: ["causal-order", "no-wait", "no-protected-write"],
    receiptIds: [receiptId],
  });
  return result;
}

export async function siblingSurvives(proof, profile, who, before, blocked) {
  const credential =
    who.execution?.handle ?? who.execution?.session?.handle ?? who.credential?.handle;
  assert(credential && blocked);
  assert.notEqual(credential, blocked);
  const after = await proof.dispatch(who, read);
  assert.deepEqual(after.actor, before.actor);
  proof.record("I6", "sibling-survival", {
    profile,
    operationId: after.operationId,
    outcome: "authorized",
    observations: ["surviving-credential", "verified-scope"],
  });
}

export async function sessionReceipt(lab, operationId, target, result) {
  const { productId, environment, issuer } = lab.options.config;
  const { rows } = await lab.sql.query(
    `SELECT operation_id,target_type,target_id,revision FROM heimdall_bindings.receipts
     WHERE operation_id=$1 AND scope=sha256(convert_to(jsonb_build_array($2::text,$3::text,$4::text)::text,'UTF8'))`,
    [operationId, productId, environment, issuer],
  );
  assert.deepEqual(rows, [
    {
      operation_id: operationId,
      target_type: "family",
      target_id: target,
      revision: String(result.revision),
    },
  ]);
  return rows[0].operation_id;
}

export async function bearerCutoff(ctx, proof) {
  const { a, b, lab } = ctx;
  const native = async (actor) => ({
    credential: (await login(lab, a, b, { actor, profile: "native" })).credential,
  });
  const lost = await native("bearer-lost");
  const survivor = await native("bearer-survivor");
  const { sessionId, clientId } = lost.credential;
  const before = await proof.dispatch(survivor, read);
  assert.equal(before.actor.clientId, clientId);
  assert.equal(before.actor.subject, lab.users.operator.id);
  await outageProbe(ctx, proof, "bearer", lost);

  const operationId = randomUUID();
  await firstAfterCommit(
    proof,
    "bearer",
    lost,
    () => a.call("revoke", { actor: "operator", key: operationId, target: sessionId }),
    (result) => sessionReceipt(lab, operationId, sessionId, result),
  );
  await siblingSurvives(proof, "bearer", survivor, before, lost.credential.handle);
}

export async function incompatibleActivation(ctx, proof) {
  const { a, b, lab } = ctx;
  if (a.language !== b.language) return;
  assert.equal((await lab.f.introspect(lab.raw)).active, true);
  await proof.dispatch({ raw: lab.raw }, read, { expected: "unauthenticated" });
  for (const profile of ["bearer", "agent", "delegated"]) {
    const p = lab.open(a.language);
    const operationId = randomUUID();
    try {
      const options = authorityOptions(lab);
      const legacy = profile === "bearer";
      if (profile === "agent") options.authority.noWorkload = true;
      if (profile === "delegated") options.authority.noHumanWorkload = true;
      await p.call(
        "init",
        { key: operationId, legacy, options: legacy ? lab.options : options },
        legacy ? "unavailable" : "invalid_argument",
      );
      proof.record("I6", "incompatible-profile-activation", {
        profile,
        lane: [p],
        operationId,
        outcome: "refused",
        observations: ["no-unbound-activation"],
      });
    } finally {
      await p.close();
    }
  }
}
