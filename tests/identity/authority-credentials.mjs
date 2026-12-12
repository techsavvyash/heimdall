import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { machineCredentials } from "../issuer/machines.mjs";
import { expectOAuthFailure } from "../issuer/provider.mjs";
import { secret } from "./lab.mjs";
import { read, removeInvoice, invoice } from "./authority-host.mjs";

// The same machine is deliberately powerful in the graph. Every instruction and
// delegated execution still has its own smaller, independently enforced ceiling.
export async function credentials(ctx, stage, peers) {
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
  const unbound = await attach(subject);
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
  await control(b, "register", { operationId: randomUUID() }, "forbidden", "base");
  assert.equal(await agents(), count);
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
  host.resources[one] = randomUUID();
  await can("resource", invoice(one), false);
  const restricted = await attach(subject, { clientId: "indexer" });
  await bind(await issue(restricted, { targets: [removeInvoice] }), "forbidden");
  const limited = await issue(restricted);
  await bind(limited);
  await auth(limited, "indexer");
  await can("indexer", read, true);
  await can("indexer", removeInvoice, false);
  stage("rotation");
  const ambiguous = await key();
  await addKey(ambiguous.subject);
  await attach(subject, { slotKey: ambiguous, expected: "unauthenticated" });
  const { original: peer, rotated, other } = peers;
  await attach(subject, {
    peer: other,
    expected: "unauthenticated",
  });
  const sibling = await attach(subject, { peer });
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
  const replacement = await attach(subject, {
    peer: rotated,
    previousId: sibling.credentialId,
    workloadId: sibling.registration.workloadId,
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
  stage("cutoffs");
  const memberships = async () =>
    (
      await lab.sql.query(
        "SELECT encode(identity_hash, 'hex') AS subject,active,generation FROM heimdall_managed.membership_generations WHERE workspace_id=$1 ORDER BY identity_hash",
        [workspace],
      )
    ).rows;
  const beforeCutoff = await memberships();
  assert.equal(beforeCutoff.length, 2);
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
  const retired = await control(a, "revokeCredential", cutoff);
  assert.equal(retired.status, "confirmed");
  assert.equal(retired.providerCleanup, "pending");
  assert.equal((await lab.f.introspect(current.body.access_token)).active, true);
  await can("base", read, false, { error: "unauthenticated" });
  await auth(base, "old", "unauthenticated");
  await auth(writer, "writer", "unauthenticated");
  await auth(delegated, "delegated", "unauthenticated");
  await can("next", read, true);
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
  await control(a, "disable", { agentSubject: subject.agentSubject, operationId: randomUUID() });
  await auth(limited, "old", "unauthenticated");
  await auth(fresh, "old", "unauthenticated");
  await can("operator", read, true);
}
