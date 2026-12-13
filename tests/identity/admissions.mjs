import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { login, passwordFlow } from "./lab.mjs";
import { decisionCheckpoint } from "./evidence.mjs";

async function journal(check, want) {
  const events = await check();
  assert.deepEqual(events.map(({ outcome }) => outcome).sort(), want.toSorted());
  return {
    operationId: events[0].decisionId,
    receiptIds: events.map(({ eventId }) => eventId),
  };
}

// The product owns invitations. Its port supplies the verified recipient and
// sponsor, while both SDKs enforce the current role ceiling before mutation.
export async function admissions(lab, a, b, record) {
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
  const graph = async () => (await lab.graph.read()).map(({ key }) => JSON.stringify(key)).sort();
  const initial = await graph();
  const refused = async ({ settings: checks, extra: begin }, outcome = "forbidden") => {
    const finish = await passwordFlow(lab, a, b, { user, settings: checks, extra: begin });
    await a.call("advance", finish, outcome, checks);
    assert.equal(await memberships(), 0);
    assert.deepEqual(await graph(), initial);
    return finish.input.ref;
  };
  const wrong = {
    ...settings,
    invitation: {
      ...settings.invitation,
      recipient: { ...settings.invitation.recipient, subject: users.visitor.id },
    },
  };
  const invitationLog = await decisionCheckpoint(
    lab,
    "enrollment.invitation_only",
    workspace,
    record,
  );
  await refused({ settings: wrong, extra });
  const changed = { ...policy, enrollment: { ...policy.enrollment, roles: ["admin"] } };
  await refused({ settings: { ...settings, changeOnClaim: changed }, extra });
  const invitationDenial = record && (await journal(invitationLog, ["deny", "allow", "deny"]));
  const domain = (name, verifiedUntil = Date.now() + 600000) => ({
    revision: "v1",
    methods: ["password"],
    enrollment: {
      kind: "verified-domain",
      domains: [{ domain: name, verifiedUntil, role: "approver", ruleId: "billing" }],
    },
  });
  const enroll = { intent: "enroll", workspaceId: workspace };
  const invalidDomainLog = await decisionCheckpoint(
    lab,
    "enrollment.verified_domain",
    workspace,
    record,
  );
  const invalidDomain = await refused({
    settings: { ...settings, policy: domain("sub.example.invalid") },
    extra: enroll,
  });
  if (record) {
    await refused({
      settings: { ...settings, policy: domain("example.invalid", Date.now() - 1) },
      extra: enroll,
    });
    record("I2", "invalid-domain", "verified-domain", "refused", ["no-grant"], {
      ...(await journal(invalidDomainLog, ["deny", "deny"])),
      workspace,
      operationId: invalidDomain,
    });
    const families = async () =>
      (await sql.query("SELECT count(*)::int AS total FROM heimdall_bindings.families")).rows[0]
        .total;
    const count = await families();
    const staleCases = [
      [
        "public",
        { policy: { ...policy, enrollment: { kind: "public" } } },
        { ...settings, policy: changed },
        enroll,
      ],
      ["invite-only", settings, { ...settings, policy: changed }, extra],
      [
        "verified-domain",
        { ...settings, policy: domain("example.invalid") },
        { ...settings, policy: domain("sub.example.invalid") },
        enroll,
      ],
    ];
    for (const [profile, old, current, input] of staleCases) {
      const stale = await passwordFlow(lab, a, b, { user, settings: old, extra: input });
      await a.call("advance", stale, "unauthenticated", current);
      assert.equal(await families(), count);
      assert.equal(await memberships(), 0);
      assert.deepEqual(await graph(), initial);
      record(
        "I2",
        "enrollment-policy-change",
        profile,
        "refused",
        ["current-policy", "no-stale-grant"],
        { workspace, operationId: stale.input.ref },
      );
    }
  }
  const allowedInvitationLog = await decisionCheckpoint(
    lab,
    "enrollment.invitation_only",
    workspace,
    record,
  );
  const invited = await login(lab, a, b, { ...reader, extra, settings });
  await a.call("authenticate", { actor: "reader", credential: invited.credential });
  const roles = async (p, actor, scope) =>
    (await p.call("roles", { actor, workspace: scope })).roles;
  assert.deepEqual(await roles(a, "reader", workspace), ["viewer"]);
  assert.equal(await memberships(), 1);
  // A separate retry uses the same durable managed operation.
  await login(lab, b, a, { ...reader, extra, settings });
  assert.equal(await memberships(), 1);
  if (record) {
    const allowed = await journal(allowedInvitationLog, ["allow", "allow"]);
    record(
      "I2",
      "invitation-admission",
      "invite-only",
      "enrolled",
      ["recipient-binding", "only-approved-roles", "retry-safe"],
      {
        workspace,
        operationId: invited.finish.input.ref,
        receiptIds: [...invitationDenial.receiptIds, ...allowed.receiptIds],
      },
    );
  }
  const visitor = { actor: "guest", user: users.visitor };
  const guest = await login(lab, a, b, { ...visitor, extra: enroll });
  assert.equal((await roles(b, "guest", workspace)).length, 0);
  assert.equal(await memberships(), 1);
  const domainSettings = {
    policy: domain("example.invalid"),
    sponsor: users.operator.id,
    expectedRecipient: users.visitor.id,
  };
  const domainLog = await decisionCheckpoint(lab, "enrollment.verified_domain", workspace, record);
  const admitted = await login(lab, a, b, { ...visitor, extra: enroll, settings: domainSettings });
  assert.deepEqual(await roles(b, "guest", workspace), ["approver"]);
  assert.equal(await memberships(), 2);
  if (record) {
    const { user: identity } = await lab.f.api("GET", "/v2/users/" + visitor.user.id);
    assert(
      identity.human.email.isVerified && identity.human.email.email.endsWith("@example.invalid"),
    );
    record(
      "I2",
      "domain-admission",
      "verified-domain",
      "enrolled",
      ["exact-verified-domain", "only-mapped-role"],
      {
        ...(await journal(domainLog, ["allow"])),
        workspace,
        operationId: admitted.finish.input.ref,
      },
    );
  }
  await a.call("authenticate", { actor: "guest", credential: guest.credential });
  assert.equal((await roles(a, "guest", south)).length, 0);
  await b.call("authenticate", { actor: "guest", credential: guest.credential });
  await b.call("members", { actor: "guest", workspace, page: { limit: 1 } }, "forbidden");
  await directory(
    lab,
    a,
    b,
    { workspace, south, reader: invited.credential, manager: credential },
    record,
  );
  return { workspace, south, credential, reader: invited.credential };
}

async function directory(lab, a, b, { workspace, south, reader, manager }, record) {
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
  const memberLog = () => decisionCheckpoint(lab, "membership.list", workspace, record);
  const listedPlain = await memberLog();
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
  async function recordPage(name, profile, outcome, flags, checkpoint) {
    if (!record) return;
    const events = await checkpoint();
    assert(events.length > 0);
    const expected = {
      listed: "allow",
      forbidden: "deny",
      refused: "invalid",
      unavailable: "unavailable",
    }[outcome];
    assert(events.every((event) => event.outcome === expected));
    record("P5", name, profile, outcome, flags, {
      workspace,
      operationId: events[0].decisionId,
      receiptIds: events.map(({ eventId }) => eventId),
    });
  }
  const listedFlags = [
    "human-and-agent-refs",
    "stable-pages",
    "owners-included",
    "least-privilege-enrichment",
  ];
  const plain = await collect("reader", page, first);
  assert(plain.every((m) => m.status === "active" && !("displayName" in m)));
  if (record) {
    await load(b, "reader");
    const repeated = await collect(
      "reader",
      page,
      await b.call("members", { actor: "reader", workspace, page }),
    );
    assert.deepEqual(repeated, plain);
    await recordPage(
      "authorized-member-page",
      "directory-plain",
      "listed",
      listedFlags,
      listedPlain,
    );
  }
  const copiedPlain = await memberLog();
  await load(a, "owner");
  await a.call("members", { ...owner, page: nextPage }, "invalid_argument");
  await load(b, "reader");
  await b.call(
    "members",
    { actor: "reader", workspace, page: { limit: 1, cursor: first.nextCursor + "a" } },
    "invalid_argument",
  );
  await recordPage(
    "tampered-or-copied-cursor",
    "directory-plain",
    "refused",
    ["no-profile-leak"],
    copiedPlain,
  );
  const names = { ...owner, page: { include: ["displayName"], limit: 3 } };
  const enrichedPage = { include: ["displayName"], limit: 1 };
  if (record) {
    await load(a, "reader");
    await a.call("members", { actor: "reader", workspace, page: enrichedPage }, "forbidden", {
      enrichmentDown: true,
    });
  }
  const listedEnriched = await memberLog();
  await load(b, "owner");
  const visible = await collect("owner", names.page, await b.call("members", names));
  assert.equal(
    visible.filter((m) => m.kind === "human" && typeof m.displayName === "string").length,
    3,
  );
  assert.deepEqual(visible.map((m) => m.principal).sort(), plain.map((m) => m.principal).sort());
  if (record) {
    const repeated = await collect("owner", names.page, await b.call("members", names));
    assert.deepEqual(repeated, visible);
    await recordPage(
      "authorized-member-page",
      "directory-enriched",
      "listed",
      listedFlags,
      listedEnriched,
    );
    assert.equal(
      (await update("assignRoles", { roles: ["admin", "approver"] })).status,
      "confirmed",
    );
  }
  await load(a, "reader");
  const enriched = await a.call("members", { actor: "reader", workspace, page: enrichedPage });
  assert(enriched.nextCursor);
  const continued = { ...enrichedPage, cursor: enriched.nextCursor };
  const copiedEnriched = await memberLog();
  await load(b, "owner");
  await b.call("members", { ...owner, page: continued }, "invalid_argument");
  await load(b, "reader");
  await b.call(
    "members",
    { actor: "reader", workspace, page: { ...continued, cursor: continued.cursor + "a" } },
    "invalid_argument",
  );
  await recordPage(
    "tampered-or-copied-cursor",
    "directory-enriched",
    "refused",
    ["no-profile-leak"],
    copiedEnriched,
  );
  const enrichmentOutage = await memberLog();
  await load(a, "owner");
  await a.call("members", names, "unavailable", { enrichmentDown: true });
  await recordPage(
    "enrichment-provider-outage",
    "directory-enriched",
    "unavailable",
    ["no-empty-success", "no-profile-leak"],
    enrichmentOutage,
  );
  const plainOutage = await memberLog();
  await load(b, "reader");
  lab.graph.online(false);
  try {
    await b.call("members", { actor: "reader", workspace, page }, "unavailable");
    await recordPage(
      "directory-graph-outage",
      "directory-plain",
      "unavailable",
      ["no-empty-success"],
      plainOutage,
    );
    const enrichedOutage = await memberLog();
    await load(a, "reader");
    await a.call("members", { actor: "reader", workspace, page: enrichedPage }, "unavailable");
    await recordPage(
      "directory-graph-outage",
      "directory-enriched",
      "unavailable",
      ["no-empty-success"],
      enrichedOutage,
    );
  } finally {
    lab.graph.online(true);
  }
  assert.equal((await update("remove")).status, "confirmed");
  const revokedFlags = ["no-profile-leak", "no-cross-tenant-count"];
  const plainRevoked = await memberLog();
  await load(b, "reader");
  await b.call("members", { actor: "reader", workspace, page: nextPage }, "forbidden");
  if (record)
    await b.call("members", { actor: "reader", workspace: south, page: nextPage }, "forbidden");
  await recordPage(
    "revoked-reader-next-page",
    "directory-plain",
    "forbidden",
    revokedFlags,
    plainRevoked,
  );
  const enrichedRevoked = await memberLog();
  await load(a, "reader");
  await a.call("members", { actor: "reader", workspace, page: continued }, "forbidden", {
    enrichmentDown: true,
  });
  if (record)
    await a.call("members", { actor: "reader", workspace: south, page: continued }, "forbidden");
  await recordPage(
    "revoked-reader-next-page",
    "directory-enriched",
    "forbidden",
    revokedFlags,
    enrichedRevoked,
  );
  await a.call("authenticate", { actor: "still-valid", credential: reader });
  assert.equal(
    (await a.call("can", { actor: "still-valid", workspace, permission: "invoice.read" })).allowed,
    false,
  );
}
