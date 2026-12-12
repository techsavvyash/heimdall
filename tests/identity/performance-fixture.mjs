import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { human, read } from "./authority-host.mjs";
import { login } from "./lab.mjs";
import { setup } from "./policy-host.mjs";

export async function performanceFixture(base) {
  const ctx = await setup(base);
  const { lab, a, b, member, user, register, attach } = ctx;
  const { operator, reader, visitor } = lab.users;
  const readerRoles = ["admin", "viewer"];
  await member("assignRoles", reader.id, readerRoles);
  await user("visitor", ["viewer"]);
  const robot = await register();
  await member("add", robot.agentSubject, ["editor"]);
  const slot = await attach(robot);

  // Exercise the authoritative barrier on a separate credential before
  // benchmarking the still-active sessions.
  const stale = await login(lab, a, b, { actor: "performance-cutoff-control" });
  const cut = await a.call("revoke", {
    actor: "operator",
    key: randomUUID(),
    target: stale.credential.sessionId,
  });
  assert.equal(cut.status, "confirmed");
  await b.call(
    "authenticate",
    {
      actor: "performance-cutoff-control",
      credential: stale.credential,
    },
    "unauthenticated",
  );

  const { issuer } = lab.stack;
  const people = [operator.id, reader.id, visitor.id, robot.agentSubject];
  const members = new Map(
    people.map((subject, index) => [
      "user:" + Buffer.from(JSON.stringify([issuer, subject])).toString("base64url"),
      {
        kind: index === 3 ? "agent" : "human",
        roles: [["owner"], readerRoles, ["viewer"], ["editor"]][index],
      },
    ]),
  );

  return { ...ctx, readerRoles, members, robot, slot };
}

export async function deepestExecution(ctx, limit) {
  assert.equal(limit, 3, "The performance fixture must reach the configured depth");
  const { lab, a, b, host, workspace, grant, handoff, bind, auth, issue, humanExecution } = ctx;
  const { operator, reader, visitor } = lab.users;
  await login(lab, a, b, { actor: "operator", user: operator });
  const { credential: readerSession } = await login(lab, a, b, { actor: "reader", user: reader });
  const { credential: visitorSession } = await login(lab, a, b, {
    actor: "visitor",
    user: visitor,
  });
  const start = Date.now();
  const plan = (ref, until) => ({
    mode: "delegated",
    authorityReference: ref.grantId,
    targets: [read],
    until,
  });
  const root = grant(human(lab, reader), { allowRedelegation: true, expiresAt: start + 295_000 });
  await handoff("create", "operator", root);
  const first = humanExecution("reader", readerSession, plan(root, start + 290_000));
  await bind(first);
  await auth(first, "performance-depth-one");

  const child = grant(ctx.slot.actor, { allowRedelegation: true, expiresAt: start + 280_000 });
  await handoff("create", "performance-depth-one", child, undefined, b);
  const second = await issue(ctx.slot, plan(child, start + 270_000));
  await bind(second);
  await auth(second, "performance-depth-two");

  const leaf = grant(human(lab, visitor), { expiresAt: start + 260_000 });
  await handoff("create", "performance-depth-two", leaf, undefined, b);
  const execution = humanExecution("visitor", visitorSession, plan(leaf, start + 250_000));
  await bind(execution);
  const result = await auth(execution, "performance-depth-three");
  assert.equal(result.mode, "delegated");
  assert.equal(result.authority, operator.id);
  assert.equal(result.subject, visitor.id);
  const assignment = host.proofs[execution.workloadEvidence];
  const ids = [root.grantId, child.grantId, leaf.grantId];
  const { productId, environment } = lab.options.config;
  const { rows } = await lab.sql.query(
    `SELECT id,body FROM heimdall_delegation.records
     WHERE product_id=$1 AND environment=$2 AND workspace_id=$3 AND id=ANY($4::text[])`,
    [productId, environment, workspace, [...ids, assignment.executionId]],
  );
  assert.equal(rows.length, limit + 1);
  const records = new Map(rows.map(({ id, body }) => [id, body]));
  assert.deepEqual(
    ids.map((id) => records.get(id).parent?.id),
    [undefined, ...ids.slice(0, -1)],
  );
  assert.equal(records.get(assignment.executionId).reference.id, leaf.grantId);
  return execution;
}

export function performanceWorkloads(ctx, limit) {
  const { lab, a, b, host, workspace, members, readerRoles } = ctx;
  const { manifest } = lab.options;
  const { operator, visitor } = lab.users;
  const actions = manifest.permissions.toReversed();
  assert.equal(actions.length, 40);
  assert.equal(new Set(actions).size, 40);
  const permissions = new Set(readerRoles.flatMap((role) => manifest.roles[role]));
  assert(actions.some((action) => permissions.has(action)));
  assert(actions.some((action) => !permissions.has(action)));
  const actor = "performance-request";
  const check = (worker, permission) =>
    worker.call("can", { actor, workspace, permission }, undefined, host);
  async function authenticate(worker, session, subject) {
    const actual = await worker.call(
      "authenticate",
      { actor, credential: session },
      undefined,
      host,
    );
    assert(
      actual.subject === subject &&
        actual.issuer === lab.stack.issuer &&
        actual.clientId === session.clientId &&
        actual.kind === "human",
    );
  }
  // Reuse the same bound session across SDKs in a workload. Create it just
  // before measuring so long-running earlier workloads cannot age it out.
  function independent(name, user, run, depCounts) {
    return {
      name,
      depCounts,
      async prepare() {
        const { credential } = await login(lab, a, b, { actor: "performance-login", user });
        return (worker) => run(worker, () => authenticate(worker, credential, user.id));
      },
    };
  }
  function individual(name, selected) {
    return independent(
      name,
      lab.users.reader,
      async (worker, authenticateRequest) => {
        for (const permission of selected) {
          await authenticateRequest();
          const result = await check(worker, permission);
          assert.equal(result.allowed, permissions.has(permission));
        }
        return { requests: selected.length, results: selected.length, decisions: selected.length };
      },
      { checks: selected.length, batches: [] },
    );
  }
  function batch(name, length, batches) {
    const selected = actions.slice(0, length);
    return independent(
      name,
      lab.users.reader,
      async (worker, authenticateRequest) => {
        await authenticateRequest();
        const reply = await worker.call(
          "policy.batch",
          { actor, workspace, input: selected },
          undefined,
          host,
        );
        assert.deepEqual(
          reply.decisions,
          selected.map((permission) => ({ permission, allowed: permissions.has(permission) })),
        );
        return { requests: 1, results: length, decisions: length + 1 };
      },
      { checks: 0, batches },
    );
  }
  let stablePages;
  const directory = independent(
    "enriched-directory-traversal",
    operator,
    async (worker, authenticateRequest) => {
      await authenticateRequest();
      const pages = [];
      let cursor;
      do {
        const page = await worker.call(
          "members",
          {
            actor,
            workspace,
            page: { limit: 2, include: ["displayName"], cursor },
          },
          undefined,
          host,
        );
        assert(Array.isArray(page.items) && page.items.length <= 2);
        pages.push(page.items);
        cursor = page.nextCursor;
        assert(pages.length <= members.size + 1, "Directory traversal did not terminate");
      } while (cursor);
      const rows = pages.flat();
      assert.equal(rows.length, members.size);
      assert.equal(new Set(rows.map(({ principal }) => principal)).size, members.size);
      for (const { principal, kind, directRoles, status, displayName } of rows) {
        const expected = members.get(principal);
        assert(expected);
        assert.equal(kind, expected.kind);
        assert.equal(status, "active");
        assert.deepEqual(directRoles.toSorted(), expected.roles.toSorted());
        assert(kind === "human" ? typeof displayName === "string" : displayName === undefined);
      }
      if (stablePages) assert.deepEqual(pages, stablePages);
      else stablePages = pages;
      return { requests: 1, results: rows.length, decisions: pages.length };
    },
  );
  const delegated = {
    name: "deepest-delegated-check",
    async prepare() {
      const execution = await deepestExecution(ctx, limit);
      return async (worker) => {
        const actual = await worker.call(
          "task.authenticate",
          { actor, execution },
          undefined,
          host,
        );
        assert(
          actual.subject === visitor.id &&
            actual.issuer === lab.stack.issuer &&
            actual.authority === operator.id &&
            actual.mode === "delegated" &&
            actual.workspace === workspace,
        );
        assert.equal((await check(worker, read.permission)).allowed, true);
        return { requests: 1, results: 1, decisions: 1 };
      };
    },
  };
  return [
    individual("single-check", [read.permission]),
    individual("forty-individual-checks", actions),
    batch("batch-at-limit", 7, [7]),
    batch("batch-past-limit", 8, [7, 1]),
    batch("batch-forty-actions", 40, [7, 7, 7, 7, 7, 5]),
    directory,
    delegated,
  ];
}
