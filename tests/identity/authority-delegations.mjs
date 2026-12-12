import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { login } from "./lab.mjs";
import { human, read, approve, removeInvoice } from "./authority-host.mjs";
import {
  firstAfterCommit,
  outageProbe,
  sessionReceipt,
  siblingSurvives,
} from "./authority-cutoffs.mjs";

const mutation = (grant) => ({
  operationId: randomUUID(),
  grantId: grant.grantId,
  expectedRevision: 1,
});
const delegate = (grant, targets, until) => ({
  mode: "delegated",
  authorityReference: grant.grantId,
  targets,
  until,
});
const instructed = (instruction) => ({
  mode: "instructed",
  authorityReference: instruction.instructionId,
  targets: [instruction.target],
});
const request = (executor, target = read) => ({
  operationId: randomUUID(),
  instructionId: randomUUID(),
  executor,
  target,
  expiresAt: Date.now() + 180_000,
});

async function direction(ctx, proof, profile, root, exercise, expansion) {
  const { execution, actor, target } = exercise;
  const scope = await proof.state("grant", root.grantId);
  assert.deepEqual(
    scope.targets.map((entry) => entry.permission).toSorted(),
    root.targets.map((entry) => entry.permission).toSorted(),
  );
  assert.equal(scope.recipient.actor.kind, profile.split("-")[1]);
  assert.equal(scope.grantor.actor.kind, profile.split("-")[0]);
  const expected = {
    subject: scope.recipient.actor.subject,
    authority: scope.grantor.actor.subject,
    mode: "delegated",
    lineage: 1,
  };
  assert.notEqual(expected.subject, expected.authority);
  const prior = await proof.auditSnapshot();
  const decision = await proof.dispatch({ execution }, target);
  assert.equal(decision.actor.subject, expected.subject);
  assert.equal(decision.actor.authority, expected.authority);
  assert.equal(decision.actor.mode, expected.mode);
  const { receiptIds } = await proof.allowedSince(prior, execution, target.permission, expected);
  proof.record("A1", "delegation-directions", {
    profile,
    target: "stateful",
    operationId: root.operationId,
    outcome: "authorized",
    observations: ["separate-actor-and-authority", "durable-decision"],
    receiptIds,
  });

  const assignment = ctx.host.proofs[execution.workloadEvidence];
  const bound = await proof.state("execution", assignment.executionId);
  assert(
    scope.allowRedelegation &&
      scope.targets.every((p) => p.permission !== expansion.target.permission),
  );
  const child = ctx.grant(expansion.recipient, {
    targets: [expansion.target],
    expiresAt: bound.expiresAt - 1000,
  });
  assert(child.expiresAt > Date.now() && child.expiresAt < scope.expiresAt);
  await ctx.handoff("create", actor, child, "forbidden", ctx.b);
  await proof.noGrant(child);
  assert.deepEqual(await proof.state("grant", root.grantId), scope);
  assert.deepEqual(await proof.state("execution", assignment.executionId), bound);
  await proof.dispatch({ execution }, expansion.target, { expected: "forbidden" });
  await proof.dispatch({ execution }, target);
  proof.record("A1", "child-scope-expansion", {
    profile,
    target: "stateful",
    operationId: child.operationId,
    outcome: "forbidden",
    observations: ["unchanged-scope"],
  });
}

export async function depthOne(ctx, peer, proof) {
  const { lab, register, attach, user, grant, bind, auth, can, handoff, humanExecution, b } = ctx;
  // Both endpoints know the trusted origin but this installation has no SPIFFE verifier.
  await attach(await register(), { peer, expected: "unauthenticated" });
  const session = await user("reader", ["admin"]);
  await user("visitor", ["viewer"]);
  const root = grant(human(lab, lab.users.reader), { allowRedelegation: true });
  await handoff("create", "operator", root);
  const execution = humanExecution("reader", session, delegate(root, [read]));
  await bind(execution);
  await auth(execution, "first");
  await can("first", read, true);
  if (proof) {
    const durable = await proof.state("grant", root.grantId);
    assert.equal(durable.revision, 1);
    assert.equal(durable.expiresAt, root.expiresAt);
    assert(Number.isSafeInteger(durable.expiresAt) && durable.expiresAt > durable.issuedAt);
    const task = await proof.state(
      "execution",
      ctx.host.proofs[execution.workloadEvidence].executionId,
    );
    assert(task.expiresAt > Date.now() && task.expiresAt <= durable.expiresAt);
    proof.record("A6", "depth-one-direct-grant", {
      profile: "standard",
      target: "stateful",
      operationId: root.operationId,
      outcome: "granted",
      observations: ["finite-deadline"],
    });
  }
  const child = grant(human(lab, lab.users.visitor), { expiresAt: Date.now() + 60000 });
  await handoff("create", "first", child, "forbidden", b);
  const { rows } = await lab.sql.query(
    "SELECT 1 FROM heimdall_delegation.records WHERE workspace_id=$1 AND id=$2",
    [ctx.workspace, child.grantId],
  );
  assert.equal(rows.length, 0);
  if (proof) {
    await proof.noGrant(child);
    proof.record("A6", "depth-one-child-grant", {
      profile: "standard",
      target: "stateful",
      operationId: child.operationId,
      outcome: "forbidden",
      observations: ["no-child-grant"],
    });
  }
}

export async function delegations(ctx, stage, proof) {
  const {
    lab,
    a,
    b,
    host,
    member,
    register,
    attach,
    issue,
    humanExecution,
    bind,
    auth,
    can,
    user,
    grant,
    handoff,
    control,
  } = ctx;
  const owner = human(lab, lab.users.operator),
    reader = human(lab, lab.users.reader),
    visitor = human(lab, lab.users.visitor);
  const readerSession = await user("reader", ["admin"]);
  await handoff("create", "operator", grant(visitor), "forbidden");
  await user("visitor", ["viewer"]);
  const agent = async () => {
    const registered = await register();
    await member("add", registered.agentSubject, ["editor"]);
    return attach(registered);
  };
  const planner = await agent(),
    analyst = await agent();
  stage("directions");
  const cover = grant(reader, { targets: [read, removeInvoice], allowRedelegation: true });
  const receipt = await handoff("create", "operator", cover);
  assert.deepEqual(await handoff("create", "operator", cover, undefined, b), receipt);
  await handoff("create", "operator", { ...cover, targets: [approve] }, "conflict");
  const humanTask = humanExecution("reader", readerSession, delegate(cover, [read, removeInvoice]));
  await bind(humanTask);
  const other = await login(lab, a, b, { actor: "same-person", user: lab.users.reader });
  await auth({ ...humanTask, session: other.credential }, "wrong-session", "forbidden");
  const refreshed = await b.call("refresh", { credential: readerSession });
  assert(refreshed.handle === readerSession.handle);
  const humanActor = await auth({ ...humanTask, session: refreshed }, "standin");
  assert.equal(humanActor.subject, reader.subject);
  assert.equal(humanActor.authority, owner.subject);
  await can("reader", removeInvoice, false);
  await can("standin", removeInvoice, true);
  await can("standin", removeInvoice, false, { settings: { excluded: reader.subject } });
  if (proof)
    await direction(
      ctx,
      proof,
      "human-human",
      cover,
      { execution: humanTask, actor: "standin", target: removeInvoice },
      { recipient: visitor, target: approve },
    );
  async function refuseChild(actor, recipient, targets, deadline) {
    const child = grant(recipient, { targets, expiresAt: deadline });
    await handoff("create", actor, child, "forbidden", b);
    const result = await lab.sql.query(
      "SELECT 1 FROM heimdall_delegation.records WHERE workspace_id=$1 AND id=$2",
      [ctx.workspace, child.grantId],
    );
    assert.equal(result.rowCount, 0);
  }
  for (const target of [visitor, planner.actor])
    await refuseChild("standin", target, [approve], Date.now() + 30_000);
  const restriction = {
    ...mutation(cover),
    targets: [read],
    expiresAt: cover.expiresAt,
    allowRedelegation: false,
  };
  assert.equal((await handoff("restrict", "operator", restriction, undefined, b)).revision, 2);
  await can("standin", read, false, { error: "forbidden" });
  await can("standin", removeInvoice, false);
  await can("standin", read, true);
  await handoff("revoke", "operator", mutation(cover), "conflict");
  await handoff("revoke", "operator", { ...mutation(cover), expectedRevision: 2 });
  await auth(humanTask, "stale", "forbidden");

  // This branch stays active through the separate ancestry, rejoin and
  // session-cutoff cases. An expiry must never be mistaken for a revocation.
  const baseline = Date.now();
  const delegatedUntil = baseline + 200_000;
  const source = await issue(planner, { targets: [approve, read], until: baseline + 270_000 });
  await bind(source);
  await auth(source, "independent");
  const issued = grant(reader, {
    targets: [approve],
    expiresAt: baseline + 240_000,
    allowRedelegation: !!proof,
  });
  await handoff("create", "independent", issued, undefined, proof ? a : b);
  const fromAgent = humanExecution(
    "reader",
    readerSession,
    delegate(issued, [approve], delegatedUntil),
  );
  await bind(fromAgent);
  assert.equal((await auth(fromAgent, "operator-task")).authority, planner.actor.subject);
  await can("operator-task", approve, true);
  await can("operator-task", read, false);
  if (proof)
    await direction(
      ctx,
      proof,
      "agent-human",
      issued,
      { execution: fromAgent, actor: "operator-task", target: approve },
      { recipient: visitor, target: read },
    );
  await handoff(
    "create",
    "independent",
    grant(reader, { targets: [removeInvoice], expiresAt: issued.expiresAt }),
    "forbidden",
    b,
  );
  const peer = grant(analyst.actor, { expiresAt: issued.expiresAt, allowRedelegation: !!proof });
  await handoff("create", "independent", peer, undefined, proof ? a : b);
  const fromPeer = await issue(analyst, delegate(peer, [read], delegatedUntil));
  await bind(fromPeer);
  assert.equal((await auth(fromPeer, "peer")).authority, planner.actor.subject);
  await can("peer", read, true);
  if (proof)
    await direction(
      ctx,
      proof,
      "agent-agent",
      peer,
      { execution: fromPeer, actor: "peer", target: read },
      { recipient: visitor, target: approve },
    );
  stage("lineage");
  const root = grant(planner.actor, { allowRedelegation: true });
  await handoff("create", "operator", root);
  const first = await issue(planner, delegate(root, [read], Date.now() + 145_000));
  await bind(first);
  assert.equal((await auth(first, "first")).authority, owner.subject);
  await can("first", read, true);
  await can("first", removeInvoice, false);
  if (proof)
    await direction(
      ctx,
      proof,
      "human-agent",
      root,
      { execution: first, actor: "first", target: read },
      { recipient: analyst.actor, target: removeInvoice },
    );
  const approved = host.proofs[first.workloadEvidence];
  host.proofs[first.workloadEvidence] = {
    ...approved,
    mode: "independent",
    authorityReference: undefined,
  };
  await auth(first, "fallback", "unauthenticated");
  host.proofs[first.workloadEvidence] = approved;
  const child = grant(analyst.actor, { allowRedelegation: true, expiresAt: Date.now() + 120_000 });
  await handoff("create", "first", { ...child, targets: [read, removeInvoice] }, "forbidden", b);
  await refuseChild("first", visitor, [read, removeInvoice], child.expiresAt);
  await handoff("create", "first", { ...child, recipient: owner }, "forbidden", b);
  await handoff("create", "first", { ...child, expiresAt: root.expiresAt + 1 }, "forbidden", b);
  await handoff("create", "first", child, undefined, b);
  const second = await issue(analyst, delegate(child, [read], Date.now() + 105_000));
  await bind(second);
  assert.equal((await auth(second, "second")).authority, owner.subject);
  const third = grant(reader, { allowRedelegation: true, expiresAt: Date.now() + 90_000 });
  await handoff("create", "second", third, undefined, b);
  const thirdTask = humanExecution(
    "reader",
    readerSession,
    delegate(third, [read], Date.now() + 72_000),
  );
  await bind(thirdTask);
  await auth(thirdTask, "third");
  await can("third", read, true);
  const fourthExecutor = proof ? await agent() : undefined;
  const fourth = grant(fourthExecutor?.actor ?? visitor, { expiresAt: Date.now() + 50000 });
  await handoff("create", "third", fourth, "forbidden", b);
  let waiting;
  if (proof) {
    await proof.noGrant(fourth);
    const independent = await issue(fourthExecutor);
    await bind(independent);
    await proof.dispatch({ execution: independent }, read);
    const fourthTask = await issue(fourthExecutor, delegate(fourth, [read], Date.now() + 30_000));
    await bind(fourthTask, "forbidden");
    await proof.dispatch({ execution: fourthTask }, read, { expected: "forbidden" });
    await proof.withProof(fourthTask, { mode: "independent", authorityReference: undefined }, () =>
      proof.dispatch({ execution: fourthTask }, read, { expected: "unauthenticated" }),
    );
    proof.record("A5", "fourth-hop", {
      target: "stateful",
      operationId: fourth.operationId,
      outcome: "forbidden",
      observations: ["no-grant", "no-mode-fallback"],
    });
    waiting = await issue(analyst, delegate(child, [read], Date.now() + 45_000));
    await bind(waiting);
  }
  const revoke = mutation(root);
  await handoff("revoke", "operator", revoke);
  for (const rejected of [first, second, thirdTask]) await auth(rejected, "denied", "forbidden");
  if (proof) {
    const durable = await proof.state("grant", root.grantId);
    assert(durable.revoked && durable.revision === 2);
    const attempt = await proof.dispatch({ execution: waiting }, read, { expected: "forbidden" });
    proof.record("A2", "parent-revocation", {
      operationId: attempt.operationId,
      outcome: "forbidden",
      observations: ["all-descendants-refused", "queued-work-revalidated"],
    });
  }
  const rows = await lab.sql.query(
    "SELECT count(*)::int AS n FROM heimdall_delegation.records WHERE workspace_id=$1 AND id=$2",
    [ctx.workspace, fourth.grantId],
  );
  assert.equal(rows.rows[0].n, 0);
  stage("instructions");
  await handoff("instruct", "operator", request(owner), "forbidden");
  const instruction = request(analyst.actor, removeInvoice);
  await handoff("instruct", "visitor", instruction, "forbidden");
  if (proof) {
    assert.equal(await proof.state("instruction", instruction.instructionId), undefined);
    const rejected = await issue(analyst, instructed(instruction));
    await bind(rejected, "forbidden");
    await proof.dispatch({ execution: rejected }, removeInvoice, { expected: "forbidden" });
    proof.record("A3", "missing-request-permission", {
      operationId: instruction.operationId,
      outcome: "forbidden",
      observations: ["no-dispatch"],
    });
  }
  await handoff("instruct", "reader", instruction);
  const runner = await issue(analyst, instructed(instruction));
  await bind(runner);
  const task = await auth(runner, "requested");
  assert.equal(task.authority, analyst.actor.subject);
  assert.equal(task.initiator, reader.subject);
  await can("requested", removeInvoice, true);
  await can("requested", read, false);
  if (proof) {
    const record = await proof.state("instruction", instruction.instructionId);
    assert.equal(record.initiator.actor.subject, reader.subject);
    assert.equal(record.executor.actor.subject, analyst.actor.subject);
    assert.deepEqual(record.target, removeInvoice);
    const before = await proof.auditSnapshot();
    const invocation = await proof.dispatch({ execution: runner }, removeInvoice);
    assert.equal(invocation.actor.subject, analyst.actor.subject);
    assert.equal(invocation.actor.authority, analyst.actor.subject);
    assert.equal(invocation.actor.initiator, reader.subject);
    const { receiptIds } = await proof.allowedSince(before, runner, removeInvoice.permission, {
      subject: analyst.actor.subject,
      authority: analyst.actor.subject,
      initiator: reader.subject,
      mode: "instructed",
    });
    proof.record("A3", "separate-instruction-and-execution", {
      operationId: instruction.operationId,
      outcome: "authorized",
      observations: ["request-permission", "executor-authority", "separate-audit-principals"],
      receiptIds,
    });
  }
  await member("assignRoles", analyst.actor.subject, ["viewer"]);
  await auth(runner, "denied", "forbidden");
  const insufficient = request(analyst.actor, removeInvoice);
  await handoff("instruct", "operator", insufficient);
  const powerless = await issue(analyst, instructed(insufficient));
  await bind(powerless, "forbidden");
  if (proof) {
    assert(await proof.state("instruction", insufficient.instructionId));
    const result = await proof.dispatch({ execution: powerless }, removeInvoice, {
      expected: "forbidden",
    });
    proof.record("A3", "missing-executor-authority", {
      operationId: result.operationId,
      outcome: "forbidden",
      observations: ["no-dispatch"],
    });
  }
  await member("assignRoles", analyst.actor.subject, ["editor"]);
  const queued = await issue(analyst, instructed(instruction));
  if (proof) await bind(queued);
  await member("remove", reader.subject);
  if (proof) {
    const result = await proof.dispatch({ execution: queued }, removeInvoice, {
      expected: "forbidden",
    });
    await proof.withProof(queued, { mode: "independent", authorityReference: undefined }, () =>
      proof.dispatch({ execution: queued }, removeInvoice, { expected: "unauthenticated" }),
    );
    proof.record("A5", "remove-initiator-before-dispatch", {
      target: "stateful",
      operationId: result.operationId,
      outcome: "forbidden",
      observations: ["no-dispatch", "no-mode-fallback"],
    });
  } else {
    await bind(queued, "forbidden");
  }
  await auth(runner, "denied", "forbidden");
  await member("add", reader.subject, ["admin"]);
  await auth(runner, "rejoined", "forbidden");
  assert(Date.now() < delegatedUntil, "Rejoin must be checked before the independent task expires");
  await auth(fromAgent, "rejoined", "forbidden");
  await can("peer", read, true);
  const replacementGrant = grant(reader);
  await handoff("create", "operator", replacementGrant);
  const original = humanExecution("reader", readerSession, delegate(replacementGrant, [read]));
  await bind(original);
  await auth(original, "before-revoke");
  const key = randomUUID();
  const commit = () =>
    a.call("revoke", { actor: "operator", target: readerSession.sessionId, key });
  let successor;
  if (proof) {
    successor = humanExecution("reader", other.credential, delegate(replacementGrant, [read]));
    await bind(successor);
    const prior = await proof.dispatch({ execution: successor }, read);
    assert.equal(prior.actor.mode, "delegated");
    assert.equal(prior.actor.authority, owner.subject);
    await outageProbe(ctx, proof, "delegated", { execution: original });
    await firstAfterCommit(proof, "delegated", { execution: original }, commit, (result) =>
      sessionReceipt(lab, key, readerSession.sessionId, result),
    );
    await siblingSurvives(
      proof,
      "delegated",
      { execution: successor },
      prior,
      readerSession.handle,
    );
  } else {
    await commit();
  }
  await auth(original, "after-revoke", "unauthenticated");
  await auth({ ...original, session: other.credential }, "other-session", "forbidden");
  if (!proof) {
    successor = humanExecution("reader", other.credential, delegate(replacementGrant, [read]));
    await bind(successor);
  }
  await auth(successor, "successor");
  await can("successor", read, true);
  await can("peer", read, true);
  await control(a, "revokeCredential", {
    operationId: randomUUID(),
    agentSubject: planner.actor.subject,
    credentialId: planner.credentialId,
  });
  await auth(fromPeer, "cutoff", "forbidden");
  assert(Date.now() < delegatedUntil, "Credential cutoff must be checked before task expiry");
  const expiring = proof && grant(analyst.actor);
  if (expiring) await handoff("create", "operator", expiring);
  const fresh = await issue(analyst, expiring ? delegate(expiring, [read]) : undefined);
  const expiry = Date.now() + (proof ? 8000 : 5000);
  const executionId = host.proofs[fresh.workloadEvidence].executionId;
  host.tasks[executionId].expiresAt = expiry;
  await bind(fresh);
  await auth(fresh, "short");
  if (proof) {
    const durable = await proof.state("execution", executionId);
    assert.equal(durable.expiresAt, expiry);
    await proof.dispatch({ execution: fresh }, read);
  }
  assert(Date.now() < expiry, "Short task must have been usable before expiry");
  await delay(Math.max(0, expiry - Date.now()));
  await auth(fresh, "expired", "forbidden");
  if (proof) {
    assert(Date.now() >= expiry);
    const result = await proof.dispatch({ execution: fresh }, read, { expected: "forbidden" });
    await proof.withProof(fresh, { mode: "independent", authorityReference: undefined }, () =>
      proof.dispatch({ execution: fresh }, read, { expected: "unauthenticated" }),
    );
    proof.record("A5", "exact-task-deadline", {
      target: "stateful",
      operationId: result.operationId,
      outcome: "forbidden",
      observations: ["no-dispatch", "no-mode-fallback"],
    });
  }
  await handoff(
    "create",
    "operator",
    grant(analyst.actor, { expiresAt: Date.now() + 900_000 }),
    "forbidden",
  );
}
