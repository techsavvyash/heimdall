import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { login } from "./lab.mjs";
import { human, read, approve, removeInvoice } from "./authority-host.mjs";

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

export async function depthOne(ctx, peer) {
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
  const child = grant(human(lab, lab.users.visitor), { expiresAt: Date.now() + 60000 });
  await handoff("create", "first", child, "forbidden", b);
  const { rows } = await lab.sql.query(
    "SELECT 1 FROM heimdall_delegation.records WHERE workspace_id=$1 AND id=$2",
    [ctx.workspace, child.grantId],
  );
  assert.equal(rows.length, 0);
}

export async function delegations(ctx, stage) {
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
  const issued = grant(reader, { targets: [approve], expiresAt: baseline + 240_000 });
  await handoff("create", "independent", issued, undefined, b);
  const fromAgent = humanExecution(
    "reader",
    readerSession,
    delegate(issued, [approve], delegatedUntil),
  );
  await bind(fromAgent);
  assert.equal((await auth(fromAgent, "operator-task")).authority, planner.actor.subject);
  await can("operator-task", approve, true);
  await can("operator-task", read, false);
  await handoff(
    "create",
    "independent",
    grant(reader, { targets: [removeInvoice], expiresAt: issued.expiresAt }),
    "forbidden",
    b,
  );
  const peer = grant(analyst.actor, { expiresAt: issued.expiresAt });
  await handoff("create", "independent", peer, undefined, b);
  const fromPeer = await issue(analyst, delegate(peer, [read], delegatedUntil));
  await bind(fromPeer);
  assert.equal((await auth(fromPeer, "peer")).authority, planner.actor.subject);
  await can("peer", read, true);
  stage("lineage");
  const root = grant(planner.actor, { allowRedelegation: true });
  await handoff("create", "operator", root);
  const first = await issue(planner, delegate(root, [read], Date.now() + 145_000));
  await bind(first);
  assert.equal((await auth(first, "first")).authority, owner.subject);
  await can("first", read, true);
  await can("first", removeInvoice, false);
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
  const fourth = grant(visitor, { expiresAt: Date.now() + 50000 });
  await handoff("create", "third", fourth, "forbidden", b);
  await handoff("revoke", "operator", mutation(root));
  for (const rejected of [first, second, thirdTask]) await auth(rejected, "denied", "forbidden");
  const rows = await lab.sql.query(
    "SELECT count(*)::int AS n FROM heimdall_delegation.records WHERE workspace_id=$1 AND id=$2",
    [ctx.workspace, fourth.grantId],
  );
  assert.equal(rows.rows[0].n, 0);
  stage("instructions");
  await handoff("instruct", "operator", request(owner), "forbidden");
  const instruction = request(analyst.actor, removeInvoice);
  await handoff("instruct", "visitor", instruction, "forbidden");
  await handoff("instruct", "reader", instruction);
  const runner = await issue(analyst, instructed(instruction));
  await bind(runner);
  const task = await auth(runner, "requested");
  assert.equal(task.authority, analyst.actor.subject);
  assert.equal(task.initiator, reader.subject);
  await can("requested", removeInvoice, true);
  await can("requested", read, false);
  await member("assignRoles", analyst.actor.subject, ["viewer"]);
  await auth(runner, "denied", "forbidden");
  const insufficient = request(analyst.actor, removeInvoice);
  await handoff("instruct", "operator", insufficient);
  await bind(await issue(analyst, instructed(insufficient)), "forbidden");
  await member("assignRoles", analyst.actor.subject, ["editor"]);
  const queued = await issue(analyst, instructed(instruction));
  await member("remove", reader.subject);
  await bind(queued, "forbidden");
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
  await a.call("revoke", { actor: "operator", target: readerSession.sessionId, key: randomUUID() });
  await auth(original, "after-revoke", "unauthenticated");
  await auth({ ...original, session: other.credential }, "other-session", "forbidden");
  const successor = humanExecution("reader", other.credential, delegate(replacementGrant, [read]));
  await bind(successor);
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
  const fresh = await issue(analyst);
  const expiry = Date.now() + 5000;
  host.tasks[host.proofs[fresh.workloadEvidence].executionId].expiresAt = expiry;
  await bind(fresh);
  await auth(fresh, "short");
  assert(Date.now() < expiry, "Short task must have been usable before expiry");
  await delay(Math.max(0, expiry - Date.now()));
  await auth(fresh, "expired", "forbidden");
  await handoff(
    "create",
    "operator",
    grant(analyst.actor, { expiresAt: Date.now() + 900_000 }),
    "forbidden",
  );
}
