import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { login, passwordFlow } from "./lab.mjs";

// The product owns invitations. Its port supplies the verified recipient and
// sponsor, while both SDKs enforce the current role ceiling before mutation.
export async function admissions(lab, a, b) {
  const { users, sql } = lab;
  const owner = { actor: "owner" };
  const { credential } = await login(lab, a, b, owner);
  await a.call("authenticate", { ...owner, credential });
  const create = async (name) => {
    await b.call("authenticate", { ...owner, credential });
    const result = await b.call("create", {
      ...owner,
      name: name + " " + randomUUID().slice(0, 8),
      key: randomUUID(),
    });
    assert.equal(result.status, "active");
    return result.workspaceId;
  };
  const workspace = await create("North");
  const south = await create("South");
  const user = users.reader;
  const reader = { actor: "reader", user };
  const extra = { intent: "enroll", workspaceId: workspace, invitationRef: "source" };
  const policy = {
    revision: "v1",
    methods: ["password"],
    enrollment: { kind: "invitation-only", roles: ["viewer"] },
  };
  const settings = {
    policy,
    invitation: {
      invitationId: "source",
      workspaceId: workspace,
      recipient: { issuer: lab.stack.issuer, subject: user.id },
      expiresAt: Date.now() + 300000,
      roles: ["viewer"],
    },
    invitationRef: "source",
    sponsor: users.operator.id,
    expectedRecipient: user.id,
  };
  const memberships = async () =>
    (
      await sql.query(
        "SELECT count(*)::int AS n FROM heimdall_managed.operations WHERE workspace_id=$1 AND kind='add_member'",
        [workspace],
      )
    ).rows[0].n;
  const initial = await lab.graph.read();
  const refused = async ({ settings: checks, extra: begin }, outcome = "forbidden") => {
    const finish = await passwordFlow(lab, a, b, { user, settings: checks, extra: begin });
    await a.call("advance", finish, outcome, checks);
    assert.equal(await memberships(), 0);
    assert.equal((await lab.graph.read()).length, initial.length);
  };
  const wrong = {
    ...settings,
    invitation: {
      ...settings.invitation,
      recipient: { ...settings.invitation.recipient, subject: users.visitor.id },
    },
  };
  await refused({ settings: wrong, extra });
  const changed = { ...policy, enrollment: { ...policy.enrollment, roles: ["admin"] } };
  await refused({ settings: { ...settings, changeOnClaim: changed }, extra });
  const domain = (name) => ({
    revision: "v1",
    methods: ["password"],
    enrollment: {
      kind: "verified-domain",
      domains: [
        { domain: name, verifiedUntil: Date.now() + 600000, role: "approver", ruleId: "billing" },
      ],
    },
  });
  const enroll = { intent: "enroll", workspaceId: workspace };
  await refused({
    settings: { ...settings, policy: domain("sub.example.invalid") },
    extra: enroll,
  });
  const invited = await login(lab, a, b, { ...reader, extra, settings });
  await a.call("authenticate", { actor: "reader", credential: invited.credential });
  const roles = async (p, actor, scope) =>
    (await p.call("roles", { actor, workspace: scope })).roles;
  assert.deepEqual(await roles(a, "reader", workspace), ["viewer"]);
  assert.equal(await memberships(), 1);
  // A separate retry uses the same durable managed operation.
  await login(lab, b, a, { ...reader, extra, settings });
  assert.equal(await memberships(), 1);
  const visitor = { actor: "guest", user: users.visitor };
  const guest = await login(lab, a, b, { ...visitor, extra: enroll });
  assert.equal((await roles(b, "guest", workspace)).length, 0);
  assert.equal(await memberships(), 1);
  const domainSettings = {
    policy: domain("example.invalid"),
    sponsor: users.operator.id,
    expectedRecipient: users.visitor.id,
  };
  await login(lab, a, b, { ...visitor, extra: enroll, settings: domainSettings });
  assert.deepEqual(await roles(b, "guest", workspace), ["approver"]);
  assert.equal(await memberships(), 2);
  await a.call("authenticate", { actor: "guest", credential: guest.credential });
  assert.equal((await roles(a, "guest", south)).length, 0);
  await b.call("authenticate", { actor: "guest", credential: guest.credential });
  await b.call("members", { actor: "guest", workspace, page: { limit: 1 } }, "forbidden");
  await directory(lab, a, b, workspace, invited.credential, credential);
  return { workspace, south, credential, reader: invited.credential };
}

async function directory(lab, a, b, workspace, reader, manager) {
  const load = async (p, actor) =>
    p.call("authenticate", { actor, credential: actor === "owner" ? manager : reader });
  const target = lab.users.reader.id;
  const owner = { workspace, actor: "owner" };
  const update = async (op, fields = {}) => {
    await load(a, "owner");
    return a.call(op, { ...owner, target, key: randomUUID(), ...fields });
  };
  assert.equal((await update("assignRoles", { roles: ["admin"] })).status, "confirmed");
  assert.equal(
    (await update("add", { target: lab.options.directoryAgent, roles: ["viewer"] })).status,
    "confirmed",
  );
  const page = { limit: 1 };
  await load(b, "reader");
  const first = await b.call("members", { actor: "reader", workspace, page });
  assert(first.nextCursor);
  assert.deepEqual(first.items[0].directRoles, ["owner"]);
  assert(!("displayName" in first.items[0]));
  const nextPage = { ...page, cursor: first.nextCursor };
  // The owners pass can end on an empty page. The continuation is authoritative.
  async function collect(actor, query, start) {
    const result = [...start.items];
    let { nextCursor } = start;
    for (let i = 0; nextCursor; i++) {
      assert(i < 10, "Directory traversal did not terminate");
      const p = i % 2 === 0 ? a : b;
      await load(p, actor);
      const page = await p.call("members", {
        actor,
        workspace,
        page: { ...query, cursor: nextCursor },
      });
      result.push(...page.items);
      nextCursor = page.nextCursor;
    }
    assert.equal(result.length, 4);
    assert.equal(new Set(result.map((m) => m.principal)).size, 4);
    assert.deepEqual(
      result.filter((m) => m.kind === "agent").map((m) => m.directRoles),
      [["viewer"]],
    );
    assert(!result.some((m) => m.kind === "agent" && "displayName" in m));
    assert.deepEqual(result.map((m) => m.directRoles.join(",")).sort(), [
      "admin",
      "approver",
      "owner",
      "viewer",
    ]);
    return result;
  }
  const plain = await collect("reader", page, first);
  assert(plain.every((m) => m.status === "active" && !("displayName" in m)));
  await load(a, "owner");
  await a.call("members", { ...owner, page: nextPage }, "invalid_argument");
  await load(b, "reader");
  await b.call(
    "members",
    { actor: "reader", workspace, page: { limit: 1, cursor: first.nextCursor + "a" } },
    "invalid_argument",
  );
  const names = { ...owner, page: { include: ["displayName"], limit: 3 } };
  await load(b, "owner");
  const visible = await collect("owner", names.page, await b.call("members", names));
  assert.equal(
    visible.filter((m) => m.kind === "human" && typeof m.displayName === "string").length,
    3,
  );
  assert.deepEqual(visible.map((m) => m.principal).sort(), plain.map((m) => m.principal).sort());
  await load(a, "reader");
  const enrichedPage = { include: ["displayName"], limit: 1 };
  const enriched = await a.call("members", { actor: "reader", workspace, page: enrichedPage });
  assert(enriched.nextCursor);
  const continued = { ...enrichedPage, cursor: enriched.nextCursor };
  await load(b, "owner");
  await b.call("members", { ...owner, page: continued }, "invalid_argument");
  await load(b, "reader");
  await b.call(
    "members",
    { actor: "reader", workspace, page: { ...continued, cursor: continued.cursor + "a" } },
    "invalid_argument",
  );
  await load(a, "owner");
  await a.call("members", names, "unavailable", { enrichmentDown: true });
  await load(b, "reader");
  lab.graph.online(false);
  try {
    await b.call("members", { actor: "reader", workspace, page }, "unavailable");
    await load(a, "reader");
    await a.call("members", { actor: "reader", workspace, page: enrichedPage }, "unavailable");
  } finally {
    lab.graph.online(true);
  }
  assert.equal((await update("remove")).status, "confirmed");
  await load(b, "reader");
  await b.call("members", { actor: "reader", workspace, page: nextPage }, "forbidden");
  await load(a, "reader");
  await a.call("members", { actor: "reader", workspace, page: continued }, "forbidden", {
    enrichmentDown: true,
  });
  await a.call("authenticate", { actor: "still-valid", credential: reader });
  assert.equal(
    (await a.call("can", { actor: "still-valid", workspace, permission: "invoice.read" })).allowed,
    false,
  );
}
