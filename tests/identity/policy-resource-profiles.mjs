import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { pairLab, read } from "./authority-host.mjs";
import { matrix } from "./lab.mjs";
import { principal } from "./operations-lifecycle-state.mjs";
import { policyObserver } from "./policy-evidence.mjs";
import { policyOptions, setup, withPolicyProfile } from "./policy-host.mjs";
import { product } from "./policy-resources.mjs";

const relation = (name) => ({ relation: { name, subject: "actor" } });
const beforeDeadline = { unexpired: { attribute: "resource.deadline" } };
const until = (...conditions) => ({ allOf: [...conditions, beforeDeadline] });

function timelineOptions(lab) {
  const configured = policyOptions(lab);
  const { manifest } = configured;
  configured.policyStack.invoice = {
    declarations: {
      actions: Object.keys(manifest.resources.invoice.permissions),
      workspacePermissions: manifest.permissions,
      roles: Object.keys(manifest.roles),
      relations: Object.keys(manifest.resources.invoice.relations),
    },
    document: {
      schemaVersion: 1,
      attributes: { "resource.deadline": { type: "timestamp", source: "resolver" } },
      permissions: {
        manage: { workspace: "members.manage" },
        review: until(relation("reviewer")),
        read: until(relation("workspace_viewers")),
        approve: until(relation("author")),
        excluded: until(relation("reviewer"), { not: relation("author") }),
      },
    },
  };
  return configured;
}

async function timeline(ctx, results) {
  const { lab, a, b, workspace, host, member, user, can } = ctx;
  const direct = product(ctx, "invoice");
  const inherited = product(ctx, "invoice");
  const creator = product(ctx, "invoice");
  const excluded = product(ctx, "invoice");
  const subject = lab.users.reader.id;
  await user("visitor", ["viewer"]);
  host.authors = Object.fromEntries(
    [creator, excluded].map(({ resource }) => [resource.incarnation, subject]),
  );
  host.deadlines = {};
  const profiles = [
    { name: "direct", row: direct, action: "review", actor: "reader" },
    { name: "inherited", row: inherited, action: "read", actor: "reader" },
    { name: "creator", row: creator, action: "approve", actor: "reader" },
    { name: "excluded", row: excluded, action: "excluded", actor: "visitor" },
  ];
  const initializations = [];
  for (const [i, { row }] of profiles.entries()) {
    const initialized = await row.mutation(
      a,
      "initialize",
      {},
      undefined,
      i < 2 ? "operator" : "reader",
    );
    assert.equal(initialized.status, "confirmed");
    initializations.push(initialized);
  }
  const visitorRelation = {
    ...excluded.relation,
    target: { issuer: lab.stack.issuer, subject: lab.users.visitor.id },
  };
  const inheritedRelation = { relation: "workspace_viewers" };
  const granted = [
    await direct.mutation(a, "grant", direct.relation),
    await inherited.mutation(b, "grant", inheritedRelation),
    initializations[2],
    await excluded.mutation(a, "grant", visitorRelation),
  ];
  assert.equal((await excluded.mutation(b, "grant", excluded.relation)).status, "confirmed");
  const check = async ({ row, action, actor }, allowed) => {
    await row.can(a, actor, action, allowed);
    await row.discover(b, actor, action, allowed);
  };
  for (const [index, profile] of profiles.entries()) {
    const { row, name } = profile;
    const { incarnation } = row.resource;
    const record = policyObserver(results, lab, [a, b], workspace, "stateful", "resource-" + name);
    // The product resolver expresses the test deadline relative to the
    // evaluator's single trusted clock sample, so checks and discovery each
    // hit the exact boundary even if a process or provider pauses.
    for (const offset of [1, 0, -1]) {
      host.deadlines[incarnation] = offset;
      await check(profile, offset > 0);
      if (name === "excluded") {
        await row.can(b, "reader", "excluded", false);
        await row.discover(a, "reader", "excluded", false);
      }
    }
    const { operationId, status } = granted[index];
    assert.equal(status, "confirmed");
    record("P9", "resource-access-time-boundaries", operationId, "enforced", [
      "before-at-after",
      "checks-and-discovery-agree",
    ]);
    host.deadlines[incarnation] = 1;
  }

  // A managed workspace-members assignment is intentionally eligible for
  // current members. An expired assignment stays expired when they rejoin.
  assert.equal((await inherited.mutation(a, "revoke", inheritedRelation)).status, "confirmed");
  const expiresAt = Date.now() + 5000;
  const timed = await inherited.mutation(b, "grant", { ...inheritedRelation, expiresAt });
  assert.equal(timed.status, "confirmed");
  await check(profiles[1], true);
  await delay(Math.max(0, expiresAt - Date.now()) + 1);
  await check(profiles[1], false);

  const identityHash = createHash("sha256").update(principal(lab, subject)).digest();
  const { productId, environment } = lab.options.config;
  const generation = async () => {
    const { rows } = await lab.sql.query(
      `SELECT generation::int,active FROM heimdall_managed.membership_generations
       WHERE (product_id,environment,workspace_id,identity_hash)=($1,$2,$3,$4)`,
      [productId, environment, workspace, identityHash],
    );
    assert.equal(rows.length, 1);
    return rows[0];
  };
  const old = await generation();
  assert.equal(old.active, true);
  await member("remove", subject);
  assert.deepEqual(await generation(), { ...old, active: false });
  await can("reader", read, false);
  for (const { row, action } of profiles) await row.can(b, "reader", action, false);
  const joined = await member("add", subject, ["viewer"]);
  assert.deepEqual(await generation(), { generation: old.generation + 1, active: true });
  await can("reader", read, true);
  for (const profile of profiles) {
    const { name, row, action } = profile;
    await row.can(b, "reader", action, false);
    await row.discover(a, "reader", action, false);
    if (name === "excluded") {
      // An old positive relationship must stay inactive. A new grant restores
      // that positive path and still cannot turn historical authorship into an allow.
      await row.can(a, "reader", "review", false);
      assert.equal((await row.mutation(a, "grant", row.relation)).status, "confirmed");
      await row.can(b, "reader", "review", true);
      await row.can(b, "reader", action, false);
      await row.discover(a, "reader", action, false);
      await check(profile, true);
    }
    policyObserver(
      results,
      lab,
      [a, b],
      workspace,
      "stateful",
      "resource-" + name,
    )("P9", "rejoin-after-membership-removal", joined.operationId, "forbidden", [
      "old-generation-inactive",
    ]);
  }
}

export async function resourceProfiles(lab, results) {
  const compiler = lab.open("go");
  try {
    const manifest = structuredClone(lab.options.manifest);
    manifest.resources.invoice.permissions.excluded = [
      ["relation:reviewer", "workspace:invoice.read"],
    ];
    await withPolicyProfile(lab, compiler, manifest, "resource-profiles", async (peer) => {
      const configured = timelineOptions(peer);
      for (const pair of matrix)
        await pairLab(peer, pair, async (base) => timeline(await setup(base), results), configured);
    });
  } finally {
    await compiler.close();
  }
}
