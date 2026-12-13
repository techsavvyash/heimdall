import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { machineCredentials } from "../issuer/machines.mjs";
import { expectOAuthFailure } from "../issuer/provider.mjs";
import { secret } from "./lab.mjs";
import { read, removeInvoice, invoice } from "./authority-host.mjs";
import { firstAfterCommit, outageProbe, siblingSurvives } from "./authority-cutoffs.mjs";

async function agentReceipt(lab, input, result) {
  const { productId, environment, issuer } = lab.options.config;
  const { rows } = await lab.sql.query(
    `SELECT operation_id,action,agent_subject,credential_id,revision FROM heimdall_agents.receipts
     WHERE operation_id=$1 AND scope=sha256(convert_to(jsonb_build_array($2::text,$3::text,$4::text)::text,'UTF8'))`,
    [input.operationId, productId, environment, issuer],
  );
  assert.deepEqual(rows, [
    {
      operation_id: input.operationId,
      action: "revokeCredential",
      agent_subject: input.agentSubject,
      credential_id: input.credentialId,
      revision: String(result.revision),
    },
  ]);
  return rows[0].operation_id;
}

async function noAgentReceipt(lab, operationId) {
  const { rowCount } = await lab.sql.query(
    "SELECT 1 FROM heimdall_agents.receipts WHERE operation_id=$1",
    [operationId],
  );
  assert.equal(rowCount, 0);
}

async function noCredential(lab, attempt) {
  const { rowCount } = await lab.sql.query(
    "SELECT 1 FROM heimdall_agents.credentials WHERE provider_subject=$1",
    [attempt.signing.subject],
  );
  assert.equal(rowCount, 0);
  await noAgentReceipt(lab, attempt.input.operationId);
}

async function verifiedInstances(ctx, proof, ordinarySlot, ordinary) {
  const { a, b, register, member, attach, issue, bind } = ctx;
  const second = await register();
  await member("add", second.agentSubject, ["editor"]);
  const secondSlot = await attach(second, { clientId: "indexer", p: a });
  const other = await issue(secondSlot);
  await bind(other);
  const task = (slot) => ({
    subject: slot.actor.subject,
    authority: slot.actor.subject,
    mode: "independent",
  });
  const across = async (p, firstIngress, secondIngress) => {
    const before = await proof.auditSnapshot();
    const first = await proof.dispatch({ execution: ordinary }, read, { p, ingress: firstIngress });
    const second = await proof.dispatch({ execution: other }, read, { p, ingress: secondIngress });
    assert.notEqual(first.actor.subject, second.actor.subject);
    assert.equal(first.actor.subject, ordinarySlot.actor.subject);
    assert.equal(second.actor.subject, secondSlot.actor.subject);
    assert.equal(first.actor.clientId, ordinarySlot.registration.clientId);
    assert.equal(second.actor.clientId, secondSlot.registration.clientId);
    assert.notEqual(first.actor.clientId, second.actor.clientId);
    const normal = await proof.allowedSince(before, ordinary, read.permission, task(ordinarySlot));
    const alternate = await proof.allowedSince(before, other, read.permission, task(secondSlot));
    assert.notEqual(normal.execution.workloadDigest, alternate.execution.workloadDigest);
    assert.notEqual(normal.execution.credentialDigest, alternate.execution.credentialDigest);
    return { first, second, normal, alternate };
  };
  const left = await across(a, "api", "tool");
  const right = await across(b, "tool", "api");
  assert.deepEqual(left.first.actor, right.first.actor);
  assert.deepEqual(left.second.actor, right.second.actor);
  assert.deepEqual(left.normal.execution, right.normal.execution);
  assert.deepEqual(left.alternate.execution, right.alternate.execution);
  proof.record("A7", "verified-agent-client-instance", {
    operationId: right.second.operationId,
    outcome: "authenticated",
    observations: ["distinct-agent", "distinct-client", "verified-instance", "across-ingress"],
    receiptIds: [...right.normal.receiptIds, ...right.alternate.receiptIds],
  });
}

async function isolatedTasks(ctx, proof, subject, delegated, writer) {
  const before = await proof.auditSnapshot();
  const [reader, deleter] = await Promise.all([
    proof.dispatch({ execution: delegated }, read),
    proof.dispatch({ execution: writer }, removeInvoice, { p: ctx.a }),
  ]);
  assert.equal(reader.actor.subject, subject.agentSubject);
  assert.equal(deleter.actor.subject, subject.agentSubject);
  assert.equal(reader.actor.clientId, deleter.actor.clientId);
  assert.notEqual(reader.actor.authority, deleter.actor.authority);
  await Promise.all([
    proof.dispatch({ execution: delegated }, removeInvoice, { expected: "forbidden" }),
    proof.dispatch({ execution: writer }, read, { p: ctx.a, expected: "forbidden" }),
  ]);
  const readDecision = await proof.allowedSince(before, delegated, read.permission, {
    subject: subject.agentSubject,
    authority: ctx.lab.users.operator.id,
    mode: "delegated",
    lineage: 1,
  });
  const writeDecision = await proof.allowedSince(before, writer, removeInvoice.permission, {
    subject: subject.agentSubject,
    authority: subject.agentSubject,
    mode: "independent",
  });
  assert.notEqual(readDecision.execution.executionDigest, writeDecision.execution.executionDigest);
  assert.equal(readDecision.execution.credentialDigest, writeDecision.execution.credentialDigest);
  proof.record("A2", "concurrent-isolated-tasks", {
    operationId: reader.operationId,
    outcome: "authorized",
    observations: ["separate-read-and-delete", "receipts-linked-to-task"],
    receiptIds: [...readDecision.receiptIds, ...writeDecision.receiptIds],
  });
}

async function ordinaryRotation(ctx, proof, subject, prior, previousExecution) {
  const { a, b, attach, issue, bind, auth, control, lab } = ctx;
  const before = await proof.credentialState(prior);
  await proof.dispatch({ execution: previousExecution }, read);
  const replacement = await attach(subject, {
    clientId: prior.registration.clientId,
    workloadId: prior.registration.workloadId,
    previousId: prior.credentialId,
    p: a,
  });
  const first = await proof.dispatch({ execution: previousExecution }, read, {
    expected: "unauthenticated",
  });
  const old = await proof.credentialState(prior);
  const current = await proof.credentialState(replacement);
  assert(old.retired && !current.retired);
  assert.equal(old.key_id, before.key_id);
  assert.notEqual(old.key_id, current.key_id);
  assert.equal(old.client_id, current.client_id);
  assert.equal(old.workload_id, current.workload_id);
  const next = await issue(replacement);
  await bind(next);
  assert.equal((await auth(next, "rotated-indexer")).clientId, current.client_id);
  await proof.dispatch({ execution: next }, read);
  await proof.dispatch({ execution: next }, removeInvoice, { expected: "forbidden" });
  const admin = { operationId: randomUUID() };
  await control(b, "register", admin, "forbidden", "rotated-indexer");
  await noAgentReceipt(lab, admin.operationId);
  proof.record("A7", "rotated-credential", {
    operationId: first.operationId,
    outcome: "authenticated",
    observations: ["restricted-routes-remain-restricted", "retired-binding-refused"],
  });
}

// The same machine is deliberately powerful in the graph. Every instruction and
// delegated execution still has its own smaller, independently enforced ceiling.
export async function credentials(ctx, stage, peers, proof) {
  const {
    a,
    b,
    host,
    control,
    member,
    register,
    key,
    addKey,
    attach,
    issue,
    bind,
    auth,
    can,
    workspace,
    create,
    lab,
  } = ctx;
  stage("registration");
  const subject = await register();
  const unbound = await attach(subject, { p: proof ? a : b });
  const inactive = await issue(unbound);
  await bind(inactive, "forbidden");
  await member("add", subject.agentSubject, ["editor"]);
  const base = await issue(unbound);
  const operation = randomUUID();
  const first = await bind(base, undefined, operation);
  assert.deepEqual(await bind(base, undefined, operation, b), first);
  const reader = await auth(base, "base");
  assert.equal(reader.subject, subject.agentSubject);
  assert.equal(reader.authority, reader.subject);
  assert.equal(reader.clientId, "trusted-runner");
  assert.equal(reader.mode, "independent");
  await can("base", read, true);
  await can("base", removeInvoice, false);
  await can("base", read, false, { context: await create() });
  const agents = async () =>
    (await lab.sql.query("SELECT count(*) FROM heimdall_agents.agents")).rows[0].count;
  const count = await agents();
  const registerAttempt = { operationId: randomUUID() };
  await control(b, "register", registerAttempt, "forbidden", "base");
  assert.equal(await agents(), count);
  if (proof) {
    await noAgentReceipt(lab, registerAttempt.operationId);
    proof.record("A7", "restricted-admin-route", {
      operationId: registerAttempt.operationId,
      outcome: "forbidden",
      observations: ["no-admin-mutation"],
    });
  }
  assert.deepEqual((await b.call("roles", { actor: "base", workspace })).roles, []);
  await b.call("verify", { raw: base.handle }, "unauthenticated");
  await auth(
    { ...base, session: { clientId: lab.options.config.clientId, handle: secret() } },
    "mixed",
    "unauthenticated",
  );
  await auth({ ...base, handle: lab.raw }, "raw", "unauthenticated");
  await issue(unbound, { settings: { clientId: "spoofed" }, error: "unauthenticated" });
  await issue(unbound, { settings: { mode: "delegated" }, error: "unauthenticated" });
  if (proof) {
    const spoofed = await proof.withProof(base, { clientId: "indexer" }, () =>
      proof.dispatch({ execution: base }, read, { ingress: "tool", expected: "unauthenticated" }),
    );
    proof.record("A7", "spoofed-client", {
      operationId: spoofed.operationId,
      outcome: "refused",
      observations: ["no-dispatch"],
    });
    const mixed = {
      ...base,
      session: { clientId: ctx.credential.clientId, handle: ctx.credential.handle },
    };
    const ambiguous = await proof.dispatch({ execution: mixed }, read, {
      expected: "unauthenticated",
    });
    proof.record("A7", "ambiguous-execution-evidence", {
      operationId: ambiguous.operationId,
      outcome: "refused",
      observations: ["no-dispatch"],
    });
  }
  stage("tasks");
  // Use a distinct independently authorized task alongside a delegated one
  // on the very same agent, client, slot and workspace.
  const onlyRead = ctx.grant(unbound.actor);
  await ctx.handoff("create", "operator", onlyRead);
  const delegated = await issue(unbound, {
    mode: "delegated",
    authorityReference: onlyRead.grantId,
  });
  await bind(delegated);
  const delegatedActor = await auth(delegated, "delegated");
  assert.equal(delegatedActor.authority, lab.users.operator.id);
  assert.equal(delegatedActor.subject, reader.subject);
  const writer = await issue(unbound, { targets: [removeInvoice] });
  await bind(writer);
  await auth(writer, "writer", undefined, a);
  await Promise.all([can("delegated", read, true), can("writer", removeInvoice, true, { p: a })]);
  await Promise.all([can("delegated", removeInvoice, false), can("writer", read, false, { p: a })]);
  await auth({ ...delegated, handle: writer.handle }, "substitution", "unauthenticated");
  await auth({ ...writer, handle: base.handle }, "substitution", "unauthenticated");
  if (proof) {
    await isolatedTasks(ctx, proof, subject, delegated, writer);
    const substitution = await proof.dispatch(
      { execution: { ...delegated, handle: writer.handle } },
      removeInvoice,
      { expected: "unauthenticated" },
    );
    proof.record("A2", "credential-substitution", {
      operationId: substitution.operationId,
      outcome: "forbidden",
      observations: ["no-write"],
    });
    const fallback = await proof.withProof(
      delegated,
      { mode: "independent", authorityReference: undefined },
      () =>
        proof.dispatch({ execution: delegated }, removeInvoice, { expected: "unauthenticated" }),
    );
    proof.record("A2", "authority-mode-fallback", {
      operationId: fallback.operationId,
      outcome: "forbidden",
      observations: ["no-write"],
    });
  }
  const original = host.proofs[base.workloadEvidence];
  host.proofs[base.workloadEvidence] = {
    ...original,
    mode: "instructed",
    authorityReference: randomUUID(),
  };
  await can("base", read, false, { error: "unauthenticated" });
  host.proofs[base.workloadEvidence] = original;
  const one = randomUUID(),
    two = randomUUID();
  host.resources[one] = workspace;
  host.resources[two] = workspace;
  const file = await issue(unbound, { targets: [invoice(one)] });
  await bind(file);
  await auth(file, "resource");
  await can("resource", invoice(one), true);
  await can("resource", invoice(two), false);
  await can("resource", read, false);
  if (proof) {
    await proof.dispatch({ execution: file }, invoice(one));
    const cross = await proof.dispatch({ execution: file }, invoice(two), {
      expected: "forbidden",
    });
    proof.record("A2", "task-target-substitution", {
      operationId: cross.operationId,
      outcome: "forbidden",
      observations: ["no-write"],
    });
  }
  host.resources[one] = randomUUID();
  await can("resource", invoice(one), false);
  const restricted = await attach(subject, { clientId: "indexer" });
  await bind(await issue(restricted, { targets: [removeInvoice] }), "forbidden");
  const limited = await issue(restricted);
  await bind(limited);
  await auth(limited, "indexer");
  await can("indexer", read, true);
  await can("indexer", removeInvoice, false);
  if (proof) await verifiedInstances(ctx, proof, unbound, base);
  stage("rotation");
  const ambiguous = await key();
  await addKey(ambiguous.subject);
  const unverified = await attach(subject, { slotKey: ambiguous, expected: "unauthenticated" });
  if (proof && a.language === b.language) {
    await noCredential(lab, unverified);
    proof.record("A4", "ambiguous-credential-activation", {
      lane: [b],
      operationId: unverified.input.operationId,
      outcome: "refused",
      observations: ["no-unbound-activation"],
    });
  }
  const { original: peer, rotated, other } = peers;
  const wrongTrust = await attach(subject, {
    peer: other,
    expected: "unauthenticated",
  });
  const sibling = await attach(subject, { peer, p: proof ? a : b });
  assert.notEqual(unbound.credentialId, sibling.credentialId);
  const before = await issue(sibling);
  await bind(before);
  const bound = await auth(before, "sibling");
  assert.equal(bound.subject, reader.subject);
  const priorProof = host.proofs[before.workloadEvidence];
  priorProof.svid = rotated;
  await can("sibling", read, false, { error: "unauthenticated" });
  priorProof.svid = peer;
  await can("sibling", read, true);
  let originalBinding;
  if (proof) {
    await noCredential(lab, wrongTrust);
    const cross = await proof.withProof(before, { svid: other, spiffeId: other.spiffeId }, () =>
      proof.dispatch({ execution: before }, read, { expected: "unauthenticated" }),
    );
    proof.record("A7", "spiffe-wrong-trust-domain", {
      profile: "spiffe-enabled",
      operationId: cross.operationId,
      outcome: "refused",
      observations: ["no-dispatch"],
    });
    const first = await proof.credentialState(unbound);
    originalBinding = await proof.credentialState(sibling);
    assert.equal(first.agent_subject, originalBinding.agent_subject);
    assert.equal(first.agent_subject, reader.subject);
    assert.notEqual(first.credential_id, originalBinding.credential_id);
    assert.notEqual(first.key_id, originalBinding.key_id);
    assert.notEqual(first.provider_subject, originalBinding.provider_subject);
    assert.notEqual(first.workload_id, originalBinding.workload_id);
    assert.equal(originalBinding.spiffe_id, peer.spiffeId);
    const precedent = await proof.dispatch({ execution: before }, read);
    assert.equal(precedent.actor.subject, first.agent_subject);
    const substitution = { ...before, handle: base.handle };
    await proof.dispatch({ execution: substitution }, read, { expected: "unauthenticated" });
    proof.record("A4", "credential-lineage", {
      operationId: precedent.operationId,
      outcome: "authenticated",
      observations: ["distinct-immutable-bindings", "same-logical-agent"],
    });
  }
  const replacement = await attach(subject, {
    peer: rotated,
    previousId: sibling.credentialId,
    workloadId: sibling.registration.workloadId,
    p: proof ? a : b,
  });
  assert.notEqual(sibling.credentialId, replacement.credentialId);
  await auth(before, "old", "unauthenticated");
  const next = await issue(replacement);
  await bind(next);
  await auth(next, "next");
  await can("next", read, true);
  await can("base", read, true);
  await can("next", removeInvoice, false);
  await control(b, "register", { operationId: randomUUID() }, "forbidden", "next");
  if (proof) {
    await proof.dispatch({ execution: before }, read, { expected: "unauthenticated" });
    const { actor, operationId } = await proof.dispatch({ execution: next }, read);
    const retired = await proof.credentialState(sibling);
    const active = await proof.credentialState(replacement);
    assert.equal(retired.spiffe_id, originalBinding.spiffe_id);
    assert.equal(retired.key_id, originalBinding.key_id);
    assert.equal(active.spiffe_id, rotated.spiffeId);
    assert.equal(retired.workload_id, active.workload_id);
    assert.notEqual(retired.key_id, active.key_id);
    assert(retired.retired && !active.retired);
    assert.equal(actor.subject, subject.agentSubject);
    proof.record("A7", "spiffe-rotation", {
      profile: "spiffe-enabled",
      operationId,
      outcome: "authenticated",
      observations: ["verified-workload", "previous-credential-refused"],
    });
  }
  stage("cutoffs");
  const memberships = async () =>
    (
      await lab.sql.query(
        "SELECT encode(identity_hash, 'hex') AS subject,active,generation FROM heimdall_managed.membership_generations WHERE workspace_id=$1 ORDER BY identity_hash",
        [workspace],
      )
    ).rows;
  const beforeCutoff = await memberships();
  // The qualification run grants a second agent access for the cross-instance control.
  assert.equal(beforeCutoff.length, proof ? 3 : 2);
  assert(beforeCutoff.every((m) => m.active));
  const { mint, signedAssertion } = machineCredentials(lab.f, lab.stack.issuer);
  const current = await mint(signedAssertion(unbound.signing));
  assert(current.status === 200 && !current.body.refresh_token && current.body.access_token);
  ctx.secrets.add(current.body.access_token);
  const cutoff = {
    operationId: randomUUID(),
    agentSubject: subject.agentSubject,
    credentialId: unbound.credentialId,
  };
  const commit = () => control(a, "revokeCredential", cutoff);
  let siblingBefore;
  if (proof) {
    await outageProbe(ctx, proof, "agent", { execution: base });
    siblingBefore = await proof.dispatch({ execution: next }, read);
  }
  const retired = proof
    ? await firstAfterCommit(proof, "agent", { execution: base }, commit, (result) =>
        agentReceipt(lab, cutoff, result),
      )
    : await commit();
  assert.equal(retired.status, "confirmed");
  assert.equal(retired.providerCleanup, "pending");
  assert.equal((await lab.f.introspect(current.body.access_token)).active, true);
  await can("base", read, false, { error: "unauthenticated" });
  await auth(base, "old", "unauthenticated");
  await auth(writer, "writer", "unauthenticated");
  await auth(delegated, "delegated", "unauthenticated");
  await can("next", read, true);
  if (proof) {
    await siblingSurvives(proof, "agent", { execution: next }, siblingBefore, base.handle);
    await b.call(
      "refresh",
      { credential: { handle: base.handle, clientId: "trusted-runner" } },
      "invalid_argument",
    );
    await b.call(
      "refresh",
      { credential: { handle: base.handle, clientId: ctx.credential.clientId } },
      "unauthenticated",
    );
    assert.deepEqual(await memberships(), beforeCutoff);
    proof.record("A4", "revoke-agent-credential", {
      operationId: cutoff.operationId,
      outcome: "unauthenticated",
      observations: [
        "first-request-refused",
        "old-refresh-refused",
        "sibling-credential-usable",
        "memberships-unchanged",
      ],
      receiptIds: [await agentReceipt(lab, cutoff, retired)],
    });
  }
  assert.equal((await control(b, "revokeCredential", cutoff)).revision, retired.revision);
  const cleanup = await control(a, "retryCleanup", { operationId: cutoff.operationId });
  assert.equal(cleanup.providerCleanup, "confirmed");
  const machine = await lab.f.api("GET", "/v2/users/" + unbound.signing.subject);
  assert.equal(machine.user.state, "USER_STATE_INACTIVE");
  assert.equal((await lab.f.introspect(current.body.access_token)).active, false);
  expectOAuthFailure(
    await mint(signedAssertion(unbound.signing)),
    "Disabled account",
    "invalid_request",
  );
  await b.call(
    "refresh",
    { credential: { handle: base.handle, clientId: "trusted-runner" } },
    "invalid_argument",
  );
  await b.call(
    "refresh",
    { credential: { handle: base.handle, clientId: lab.options.config.clientId } },
    "unauthenticated",
  );
  await auth(base, "after-cleanup", "unauthenticated");
  assert.deepEqual(await memberships(), beforeCutoff);
  if (proof) {
    await proof.dispatch({ execution: base }, read, { expected: "unauthenticated" });
    const local = await proof.credentialState(unbound);
    assert(local.retired && local.cleanup === "confirmed");
    proof.record("A4", "revoke-credential-upstream-cleanup", {
      operationId: cutoff.operationId,
      outcome: "reconciled",
      observations: ["local-block-remains", "issuer-rejection", "durable-receipt"],
      receiptIds: [await agentReceipt(lab, cutoff, retired)],
    });
  }
  const attempts = { actor: "operator", target: "trusted-runner", key: randomUUID() };
  const revoked = await a.call("revokeByClient", attempts);
  assert.equal(revoked.providerCleanup, "confirmed");
  assert.equal((await b.call("revokeByClient", attempts)).replayed, true);
  await auth(next, "old", "unauthenticated");
  await can("indexer", read, true);
  const fresh = await issue(replacement);
  await bind(fresh);
  await auth(fresh, "fresh");
  await can("fresh", read, true);
  if (proof) await ordinaryRotation(ctx, proof, subject, restricted, limited);
  await control(a, "disable", { agentSubject: subject.agentSubject, operationId: randomUUID() });
  await auth(limited, "old", "unauthenticated");
  await auth(fresh, "old", "unauthenticated");
  await can("operator", read, true);
}
