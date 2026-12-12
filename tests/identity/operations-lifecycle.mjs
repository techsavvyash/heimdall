import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { login, openPair } from "./lab.mjs";
import { policyOptions } from "./policy-host.mjs";
import {
  audit,
  journal,
  owners,
  principal,
  receipt,
  workspaceState,
  workspaceTuples,
} from "./operations-lifecycle-state.mjs";

const operator = "operator";
const reader = "reader";
const writeCount = (lab) => lab.graph.writes.length;
const createInput = () => ({ name: "Lifecycle " + randomUUID(), key: randomUUID() });
const memberInput = (workspace, target, extra = {}) => ({
  workspace,
  target,
  key: randomUUID(),
  ...extra,
});

function configuredOptions(lab, maintenance) {
  const options = policyOptions(lab);
  const controls = [
    "membership.import",
    "ownership.grant_owner",
    "ownership.revoke_owner",
    "ownership.transfer",
    "workspace.operation.read",
    "workspace.retire",
  ];
  for (const client of options.authority.clients) {
    if (client.principals.includes("human")) client.administration.push(...controls);
  }
  options.manifest = { ...options.manifest, multipleOwners: true };
  options.lifecycle = maintenance;
  return options;
}

// Bound deployments require a revocable session even for operator imports.
// The importer has no workspace membership and no general administration grant.
export async function verifyLifecycle(lab, pair, observe, secrets) {
  const options = configuredOptions(lab, {
    importTarget: lab.users.reader.id,
    importOperator: lab.users.visitor.id,
  });
  const cases = [onboard, importMember, addOwner, transfer, lastOwner, retire];
  await openPair(
    lab,
    pair,
    async (a, b) => {
      const sessions = new Map();
      for (const actor of [operator, reader, "visitor"]) {
        const { credential } = await login(lab, a, b, { actor, user: lab.users[actor] });
        sessions.set(actor, credential);
        secrets.add(credential.handle);
      }
      function bind(worker) {
        return async (op, fields = {}, expected, lifecycle = {}, actor = operator) => {
          if (actor) await worker.call("authenticate", { actor, credential: sessions.get(actor) });
          return worker.call(op, { actor, ...fields }, expected, { lifecycle });
        };
      }
      let processes;
      const fresh = async (index, run) => {
        const worker = lab.open(pair[index]);
        processes[index] = worker.pid;
        try {
          await worker.call("init", { options, effect: index === 1 });
          return await run(bind(worker));
        } finally {
          await worker.close();
        }
      };
      const left = bind(a);
      const right = bind(b);
      const create = async (input = createInput()) => {
        const status = await left("create", input);
        assert.equal(status.status, "active");
        return status;
      };
      const createWorkspace = async () => {
        const result = await create();
        if (options.policyStack) await initialize(left, result.workspaceId);
        return result.workspaceId;
      };
      const ctx = {
        lab,
        sessions,
        left,
        right,
        create,
        createWorkspace,
        writer: (run) => fresh(0, run),
        restart: (run) => fresh(1, run),
        operatorId: lab.users.operator.id,
        readerId: lab.users.reader.id,
        sibling: await createWorkspace(),
      };
      await addMember(ctx, ctx.sibling, ctx.readerId);
      for (const exercise of cases) {
        processes = [a.pid, b.pid];
        const { name, status, outcome, observations } = await exercise(ctx);
        assert(processes.every(Boolean) && processes[0] !== processes[1]);
        observe(name, {
          processes,
          productId: options.config.productId,
          environment: options.config.environment,
          storeId: options.config.openfga.storeId,
          outcome,
          observations,
          operationId: status.operationId,
          workspace: status.workspaceId,
        });
      }
    },
    options,
  );
}

async function initialize(call, workspace) {
  const rolePolicy = await call("policy.roles.initialize", {
    workspace,
    input: { idempotencyKey: randomUUID() },
  });
  assert.equal(rolePolicy.status, "confirmed");
}

async function addMember({ left }, workspace, target, roles = ["viewer"]) {
  const status = await left("add", memberInput(workspace, target, { roles }));
  assert.equal(status.status, "confirmed");
}

async function check(
  call,
  workspace,
  allowed,
  { actor = operator, permission = "invoice.read", error } = {},
) {
  const result = await call("can", { workspace, permission }, error, {}, actor);
  if (!error) assert.equal(result.allowed, allowed);
}

async function operation(lab, status, kind, state, generation, dispatches) {
  const [entry, ...extra] = await journal(lab, status.workspaceId, kind);
  assert.equal(extra.length, 0, "Unexpected duplicate lifecycle journal entry");
  assert(entry, "Missing lifecycle journal entry");
  assert.equal(entry.operationId, status.operationId);
  assert.equal(entry.state, state);
  assert.equal(entry.generation, generation);
  assert.equal(entry.dispatches, dispatches);
  return entry.intent;
}

async function onboard(ctx) {
  const { lab, right, create } = ctx;
  const input = createInput();
  const writes = writeCount(lab);
  const status = await create(input);
  const { operationId, workspaceId } = status;
  assert.deepEqual(await right("create", input), status);
  const changed = { ...input, name: input.name + " changed" };
  await right("create", changed, "conflict");
  assert.deepEqual(await right("lifecycle.status", { input: { operationId } }), status);
  await right("lifecycle.status", { input: { operationId } }, "not_found", {}, reader);
  assert.equal(writeCount(lab), writes + 1, "Onboarding replay dispatched another bootstrap");
  const { productId, environment } = lab.options.config;
  const { rows } = await lab.sql.query(
    `SELECT workspace_id FROM heimdall_managed.workspaces
     WHERE product_id=$1 AND environment=$2 AND name IN ($3,$4)`,
    [productId, environment, input.name, changed.name],
  );
  assert.deepEqual(rows, [{ workspace_id: workspaceId }]);
  assert.deepEqual(await workspaceState(lab, workspaceId), {
    name: input.name,
    lifecycle: "active",
    blocked: false,
    candidates: 1,
  });
  assert.deepEqual(await owners(lab, workspaceId), [principal(lab, ctx.operatorId)]);
  const intent = await operation(lab, status, "create_workspace", "completed", 4, 1);
  assert.equal(intent.name, input.name);
  assert.equal(intent.actor.subject, ctx.operatorId);
  await receipt(lab, status, "create_workspace", "workspace.create", "confirmed");
  await initialize(right, workspaceId);
  await check(right, workspaceId, true);
  return {
    name: "retry-workspace-onboarding",
    status,
    outcome: "idempotent",
    observations: ["one-workspace", "changed-payload-conflicts", "durable-receipt"],
  };
}

// Authenticate each page as a new application request so a large directory
// never depends on one principal surviving the entire scan.
async function discover(call, actor = operator) {
  const items = new Set();
  const seen = new Set();
  let cursor;
  do {
    const page = await call(
      "lifecycle.discover",
      { page: { cursor, limit: 6 } },
      undefined,
      {},
      actor,
    );
    assert(page.items.length <= 6);
    for (const item of page.items) {
      assert(!items.has(item));
      items.add(item);
    }
    cursor = page.cursor;
    assert(!seen.has(cursor) && seen.size < 50);
    seen.add(cursor);
  } while (cursor);
  return items;
}

async function interrupted(ctx, kind, intentAction, scope, fault, write, subject = ctx.operatorId) {
  const { lab, sibling } = ctx;
  const writes = writeCount(lab);
  const pending = await ctx.writer(async (call) => {
    lab.graph.inject(fault);
    const status = await write(call);
    assert.equal(status.status, "pending");
    assert.equal(status.reason, "recovery_required");
    return status;
  });
  const workspace = pending.workspaceId;
  assert.equal(writeCount(lab), writes + 1);
  await operation(lab, pending, kind, "uncertain", 3, 1);
  await receipt(lab, pending, kind, intentAction, "uncertain");
  const state = await workspaceState(lab, workspace);
  assert.equal(state.lifecycle, "active");
  assert.equal(state.blocked, true);
  const proof = {
    workspaceId: workspace,
    operationId: pending.operationId,
    generation: 3,
    kind,
    evidenceId: randomUUID(),
  };
  const request = {
    workspace,
    input: {
      operationId: proof.operationId,
      generation: proof.generation,
      kind,
      subject,
    },
  };
  const verifyGate = async (call) => {
    await check(call, workspace, false, { error: "unavailable" });
    await check(call, sibling, true);
    // Discovery scans unblocked candidates. A dependency outage fails the page,
    // while an explicitly gated workspace must disappear without hiding siblings.
    const visible = await discover(call);
    assert(!visible.has(workspace) && visible.has(sibling));
    await call(
      "add",
      memberInput(workspace, lab.users.visitor.id, { roles: ["viewer"] }),
      "unavailable",
    );
  };
  await ctx.restart(async (call) => {
    assert.deepEqual(await write(call), pending);
    await verifyGate(call);
    await call("lifecycle.recover", request, "forbidden", scope);
  });
  assert.equal(
    writeCount(lab),
    writes + 1,
    "Restart or rejected recovery dispatched a graph write",
  );
  return {
    pending,
    state,
    async recover(call, status) {
      await call("lifecycle.recover", request, "forbidden", scope);
      // The writer has exited. The isolated proxy has now finished or drained its
      // only outstanding request, and the harness has scheduled no other writers.
      const drained = { ...scope, recovery: proof };
      await call("lifecycle.recover", { ...request, workspace: sibling }, "forbidden", drained);
      await call("lifecycle.recover", request, "forbidden", drained, reader);
      await call(
        "lifecycle.recover",
        { ...request, input: { ...request.input, generation: 2 } },
        "conflict",
        drained,
      );
      await verifyGate(call);
      assert.equal(writeCount(lab), writes + 1, "Unverified recovery changed the graph");
      const recovered = await call("lifecycle.recover", request, undefined, drained);
      assert.deepEqual(recovered, {
        operationId: pending.operationId,
        workspaceId: workspace,
        status,
      });
      await call("lifecycle.recover", request, "conflict", drained);
      assert.deepEqual(await write(call), recovered);
      await operation(lab, recovered, kind, "completed", 6, 2);
      await receipt(lab, recovered, kind, intentAction, "recovered", proof.evidenceId);
      return recovered;
    },
  };
}

async function importMember(ctx) {
  const importer = ctx.sessions.get("visitor");
  const subject = ctx.lab.users.visitor.id;
  const { lab, left, right, readerId, sibling } = ctx;
  const workspace = await ctx.createWorkspace();
  const scope = { importWorkspace: workspace };
  const input = memberInput(workspace, readerId, {
    roles: ["viewer"],
    raw: importer.handle,
  });
  const other = { ...input, raw: ctx.sessions.get(reader).handle };
  const invoke = (call, fields, expected, policy = scope) =>
    call("lifecycle.import", fields, expected, policy, null);
  const writes = writeCount(lab);
  await invoke(left, { ...input, raw: lab.raw }, "unauthenticated");
  await invoke(left, { ...input, workspace: sibling }, "forbidden");
  await invoke(right, other, "forbidden");
  await invoke(right, { ...input, target: lab.users.visitor.id }, "forbidden");
  assert.equal(writeCount(lab), writes);
  const pending = await interrupted(
    ctx,
    "add_member",
    "membership.import",
    scope,
    "lost-write",
    (call) => invoke(call, input),
    subject,
  );
  const tuples = await workspaceTuples(lab, workspace);
  const relations = tuples
    .filter(({ user }) => user === principal(lab, readerId))
    .map(({ relation }) => relation)
    .sort();
  assert.deepEqual(relations, ["member", lab.graph.expected.roles.viewer.assignment].sort());
  const status = await ctx.restart(async (call) => {
    const result = await pending.recover(call, "confirmed");
    await invoke(call, { ...input, roles: ["approver"] }, "conflict");
    await invoke(call, input, "forbidden", {});
    const revoked = await left(
      "revoke",
      { target: importer.sessionId, key: randomUUID() },
      undefined,
      {},
      "visitor",
    );
    assert.equal(revoked.status, "confirmed");
    await invoke(call, input, "unauthenticated");
    await check(call, workspace, true, { actor: reader });
    await check(call, workspace, false, { actor: reader, permission: "invoice.approve" });
    return result;
  });
  assert.equal(writeCount(lab), writes + 1, "Verified committed import was redispatched");
  const intent = await operation(lab, status, "add_member", "completed", 6, 2);
  assert.equal(intent.actor.subject, subject);
  assert.equal(intent.target.subject, readerId);
  assert.deepEqual(intent.roles, ["viewer"]);
  assert.equal((await workspaceState(lab, workspace)).candidates, 2);
  return {
    name: "import-membership-restart",
    status,
    outcome: "idempotent",
    observations: ["one-import", "changed-payload-conflicts", "operator-scope", "durable-receipt"],
  };
}

async function addOwner(ctx) {
  const { lab, left, right, operatorId, readerId, sibling } = ctx;
  const workspace = await ctx.createWorkspace();
  await addMember(ctx, workspace, readerId);
  const input = memberInput(workspace, readerId);
  const writes = writeCount(lab);
  await right("lifecycle.grantOwner", input, "forbidden", {}, reader);
  await left("lifecycle.grantOwner", { ...input, target: lab.users.visitor.id }, "not_found");
  assert.equal(writeCount(lab), writes);
  const status = await left("lifecycle.grantOwner", input);
  assert.equal(status.status, "confirmed");
  await ctx.restart(async (call) => {
    assert.deepEqual(await call("lifecycle.grantOwner", input), status);
    await check(call, workspace, true, { actor: reader, permission: "invoice.delete" });
    await check(call, sibling, false, { actor: reader, permission: "invoice.delete" });
  });
  assert.equal(writeCount(lab), writes + 1);
  assert.deepEqual(
    await owners(lab, workspace),
    [principal(lab, operatorId), principal(lab, readerId)].sort(),
  );
  assert.deepEqual(await owners(lab, sibling), [principal(lab, operatorId)]);
  const intent = await operation(lab, status, "grant_owner", "completed", 4, 1);
  assert.equal(intent.target.subject, readerId);
  await receipt(lab, status, "grant_owner", "grant_owner", "confirmed");
  return {
    name: "add-workspace-owner",
    status,
    outcome: "granted",
    observations: ["bounded-owner-scope", "durable-receipt"],
  };
}

async function transfer(ctx) {
  const { lab, operatorId, readerId } = ctx;
  const workspace = await ctx.createWorkspace();
  await addMember(ctx, workspace, readerId);
  const input = memberInput(workspace, readerId);
  const op = (call) => call("transferOwnership", input);
  const writes = writeCount(lab);
  const pending = await interrupted(ctx, "transfer_owner", "transfer_owner", {}, "late-write", op);
  assert.deepEqual(
    await owners(lab, workspace),
    [principal(lab, operatorId)],
    "Delayed owner grant arrived before draining",
  );
  await lab.graph.drain();
  assert.deepEqual(
    await owners(lab, workspace),
    [principal(lab, operatorId), principal(lab, readerId)].sort(),
    "Transfer must grant ownership before removing it",
  );
  const status = await ctx.restart(async (call) => {
    const result = await pending.recover(call, "confirmed");
    await check(call, workspace, true, { actor: reader, permission: "invoice.delete" });
    await check(call, workspace, false, { permission: "invoice.delete" });
    return result;
  });
  assert.equal(writeCount(lab), writes + 2);
  assert.deepEqual(await owners(lab, workspace), [principal(lab, readerId)]);
  assert(
    (await workspaceTuples(lab, workspace)).some(
      ({ relation, user }) => relation === "member" && user === principal(lab, operatorId),
    ),
  );
  return {
    name: "transfer-ownership-restart",
    status,
    outcome: "recovered",
    observations: ["ordered-grant-and-removal", "durable-receipt"],
  };
}

async function lastOwner(ctx) {
  const { lab, left, right, operatorId, readerId } = ctx;
  const workspace = await ctx.createWorkspace();
  await addMember(ctx, workspace, readerId);
  const granted = await left("lifecycle.grantOwner", memberInput(workspace, readerId));
  assert.equal(granted.status, "confirmed");
  const calls = [left, right];
  const actors = [operator, reader];
  const commands = [memberInput(workspace, operatorId), memberInput(workspace, readerId)];
  const writes = writeCount(lab);
  const results = await Promise.all(
    calls.map((call, i) =>
      call(
        "lifecycle.revokeOwner",
        commands[i],
        [undefined, "conflict", "unavailable"],
        {},
        actors[i],
      ),
    ),
  );
  assert.equal(results.filter(({ status }) => status === "confirmed").length, 1);
  const winner = results.findIndex(({ status }) => status === "confirmed");
  const loser = 1 - winner;
  assert(["conflict", "unavailable"].includes(results[loser].refused));
  // Reservation may refuse an overlapping attempt while the gate is held. The
  // same request at the settled revision must encounter the last-owner conflict.
  await calls[loser]("lifecycle.revokeOwner", commands[loser], "conflict", {}, actors[loser]);
  const status = results[winner];
  await calls[loser]("lifecycle.revokeOwner", commands[winner], "conflict", {}, actors[loser]);
  assert.deepEqual(
    await calls[winner]("lifecycle.revokeOwner", commands[winner], undefined, {}, actors[winner]),
    status,
  );
  await check(calls[loser], workspace, true, {
    actor: actors[loser],
    permission: "invoice.delete",
  });
  await check(calls[winner], workspace, false, {
    actor: actors[winner],
    permission: "invoice.delete",
  });
  assert.deepEqual(await owners(lab, workspace), [principal(lab, commands[loser].target)]);
  assert.equal(writeCount(lab), writes + 1);
  const intent = await operation(lab, status, "revoke_owner", "completed", 4, 1);
  assert.equal(intent.target.subject, commands[winner].target);
  await receipt(lab, status, "revoke_owner", "revoke_owner", "confirmed");
  const decisions = (await audit(lab, workspace)).filter(
    ({ action, eventType }) =>
      action === "ownership.revoke_owner" && eventType === "heimdall.authorization.completed",
  );
  assert(
    decisions.some(
      ({ actor, outcome }) => actor.subject === commands[loser].target && outcome === "unavailable",
    ),
  );
  return {
    name: "last-owner-race",
    status,
    outcome: "conflict",
    observations: ["owner-survives", "durable-receipt"],
  };
}

async function retire(ctx) {
  const { lab, left, right, readerId, sibling } = ctx;
  const original = createInput();
  const created = await ctx.create(original);
  const workspace = created.workspaceId;
  await initialize(left, workspace);
  await addMember(ctx, workspace, readerId);
  const roles = Object.keys(lab.options.manifest.roles).filter(
    (role) => role !== lab.options.manifest.ownerRole,
  );
  // Public membership writes populate enough direct tuples for multiple purge batches.
  for (let i = 0; i < 4; i++) await addMember(ctx, workspace, randomUUID(), roles);
  const scope = { retireWorkspace: workspace };
  const input = { workspace, key: randomUUID() };
  const op = (call) => call("lifecycle.retire", input, undefined, scope);
  const tuples = await workspaceTuples(lab, workspace);
  assert(tuples.length > 20);
  await check(left, workspace, true);
  await check(right, workspace, true, { actor: reader });
  const visible = await discover(right);
  assert(visible.has(workspace) && visible.has(sibling));
  await right("lifecycle.retire", input, "forbidden", scope, reader);
  await left("lifecycle.retire", { ...input, workspace: sibling }, "forbidden", scope);
  const writes = writeCount(lab);
  const pending = await interrupted(
    ctx,
    "retire_workspace",
    "retire_workspace",
    scope,
    "lost-write",
    op,
  );
  assert(pending.state.candidates > 0);
  assert.equal((await workspaceTuples(lab, workspace)).length, tuples.length - 20);
  const status = await ctx.restart(async (call) => {
    const result = await pending.recover(call, "retired");
    assert.deepEqual(
      await call("create", original),
      created,
      "A historical create receipt changed",
    );
    await call("lifecycle.retire", { ...input, key: randomUUID() }, "forbidden", scope);
    for (const actor of [operator, reader]) {
      await check(call, workspace, false, { actor });
      await check(call, sibling, true, { actor });
      const discovered = await discover(call, actor);
      assert(!discovered.has(workspace) && discovered.has(sibling));
    }
    return result;
  });
  assert.equal(writeCount(lab), writes + Math.ceil(tuples.length / 20));
  assert.deepEqual(await workspaceTuples(lab, workspace), []);
  assert.deepEqual(await workspaceState(lab, workspace), {
    name: original.name,
    lifecycle: "tombstoned",
    blocked: false,
    candidates: 0,
  });
  return {
    name: "retirement-restart",
    status,
    outcome: "retired",
    observations: ["gate-closed", "no-surviving-access", "sibling-usable", "durable-receipt"],
  };
}
