import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { worker } from "../bindings/lab.mjs";
import { login, openPair, withIdentityLab } from "../identity/lab.mjs";
import { restoreCompatible, withPreviousRole } from "./rollback.mjs";
import { sha256 } from "./candidate.mjs";

function oldReader(language, paths, url, lab) {
  const client = worker(language, paths, url, 25000);
  let closed = false;
  return {
    pid: client.pid,
    async call(op, fields = {}, expected) {
      assert(!closed);
      return client.request({}, { op, options: lab.options, raw: lab.raw, ...fields }, expected);
    },
    async close() {
      if (!closed) {
        closed = true;
        await client.close();
      }
    },
  };
}

async function exercisePrevious(lab, pair, legacy, oldURL, drain, mark) {
  const old = pair.map((sdk) => oldReader(sdk, legacy, oldURL, lab));
  const incoming = [];
  try {
    mark("v0.5 admission");
    for (const client of old) {
      assert.deepEqual(await client.call("ready"), { ready: true });
      assert.deepEqual(await client.call("verify"), { verified: true });
    }
    mark("v0.5 workspace grant");
    const grant = await old[0].call("create", { key: randomUUID() });
    assert.equal(grant.status, "active");
    assert(grant.workspaceId && grant.operationId);
    const workspace = grant.workspaceId;
    assert.deepEqual(await old[1].call("can", { workspace }), { allowed: true });
    mark("rolling drain");
    for (let i = 0; i < 2; i++) {
      await old[i].close();
      const next = lab.open(pair[i]);
      incoming.push(next);
      assert(!old.some((client) => client.pid === next.pid));
      await next.call("ready", { options: lab.options }, "unavailable");
      if (i === 0) assert.deepEqual(await old[1].call("can", { workspace }), { allowed: true });
    }
    await drain();
    return grant;
  } finally {
    await Promise.all([...old, ...incoming].map((client) => client.close()));
  }
}

async function fenceOldReaders(lab, pair, legacy, url) {
  for (const sdk of pair) {
    const client = oldReader(sdk, legacy, url, lab);
    try {
      // Even a fresh old process given the new DB login cannot use v6.
      await client.call("ready", {}, "unavailable");
      await client.call("verify", {}, "unavailable");
    } finally {
      await client.close();
    }
  }
}

async function history(lab, workspace) {
  const { rows } = await lab.sql.query(
    "SELECT e.event_id, e.event, d.event_id AS queued FROM heimdall.audit_events e LEFT JOIN heimdall.audit_deliveries d ON (d.product_id,d.environment,d.event_id)=(e.product_id,e.environment,e.event_id) AND d.sink_id='siem' ORDER BY e.event_id",
  );
  assert(rows.length > 0);
  const receipts = new Map();
  let previous = false;
  for (const row of rows) {
    const event = JSON.parse(Buffer.from(row.event.payload, "base64url").toString());
    assert.equal(row.queued, row.event_id);
    assert.equal(event.eventId, row.event_id);
    assert.equal(event.environment, lab.options.config.environment);
    assert.equal(event.productId, lab.options.config.productId);
    if (event.sdkVersion === "0.5.0" && event.tenantId === workspace && event.outcome === "allow")
      previous = true;
    receipts.set(row.event_id, sha256(row.event.payload));
  }
  assert(previous, "Missing v0.5 workspace decision");
  const { rows: generation } = await lab.sql.query(
    "SELECT generation,active FROM heimdall_managed.membership_generations WHERE workspace_id=$1",
    [workspace],
  );
  assert.equal(generation.length, 1);
  assert(generation[0].active && Number(generation[0].generation) > 0);
  return { receipts, generation };
}

async function retained(lab, workspace, original) {
  const current = await history(lab, workspace);
  assert.deepEqual(current.generation, original.generation);
  for (const [id, digest] of original.receipts) assert.equal(current.receipts.get(id), digest);
}

async function verifyCutoff(lab, a, b, target, workspace) {
  const { credential, key, survivor } = target;
  await b.call("authenticate", { actor: "revoked", credential }, "unauthenticated");
  await b.call("refresh", { credential }, "unauthenticated");
  await a.call("verify", { raw: lab.raw }, "unauthenticated");
  const saved = await lab.sql.query(
    "SELECT revision FROM heimdall_bindings.receipts WHERE operation_id=$1 AND target_id=$2 AND target_type='family'",
    [key, credential.sessionId],
  );
  assert.equal(saved.rowCount, 1);
  const who = await a.call("authenticate", { actor: "survivor", credential: survivor });
  assert.equal(who.subject, lab.users.operator.id);
  assert.deepEqual(
    await a.call("can", { actor: "survivor", workspace, permission: "invoice.read" }),
    { allowed: true },
  );
}

export async function upgrade(pair, installed, records, mark) {
  const { legacy, current } = installed;
  const previousMigrate = process.env.HEIMDALL_TEST_IDENTITY_MIGRATE;
  try {
    mark("v0.5 installation");
    process.env.HEIMDALL_TEST_IDENTITY_MIGRATE = legacy.migrate;
    await withIdentityLab(
      false,
      () => {},
      async (lab) => {
        process.env.HEIMDALL_TEST_IDENTITY_MIGRATE = current.migrate;
        await withPreviousRole(lab, async (oldURL, drain) => {
          const grant = await exercisePrevious(lab, pair, legacy, oldURL, drain, mark);
          const { workspaceId: workspace, operationId } = grant;
          const observe = records.observer(lab.options.config, "O3", pair);
          mark("v0.6 activation");
          await lab.db.activate();
          await lab.db.activateAuthority();
          await lab.db.activatePolicies();
          const preserved = await history(lab, workspace);
          const writes = lab.graph.writes.length;
          mark("old reader refusal");
          await fenceOldReaders(lab, pair, legacy, lab.db.writerURL);
          const cutoff = await openPair(lab, pair, async (a, b) => {
            const processes = [a.pid, b.pid];
            mark("unbound client refusal");
            await a.call("verify", { raw: lab.raw }, "unauthenticated");
            await b.call("verify", { raw: lab.raw }, "unauthenticated");
            observe("unbound-legacy-client", {
              workspace,
              operationId,
              processes,
              outcome: "refused",
              observations: ["no-weaker-path"],
            });
            mark("migrated sign-in");
            const { credential } = await login(lab, a, b);
            assert.deepEqual(
              await b.call("can", { actor: "operator", workspace, permission: "invoice.read" }),
              { allowed: true },
            );
            await retained(lab, workspace, preserved);
            observe("migrate-v05-rolling-upgrade", {
              workspace,
              operationId,
              processes,
              outcome: "upgraded",
              observations: ["one-process-at-a-time", "migrated-clients-usable", "durable-state"],
              receiptIds: [...preserved.receipts.keys()],
            });
            const { credential: survivor } = await login(lab, b, a, { profile: "cli" });
            if (pair[0] === pair[1]) {
              const consumer = records.observer(lab.options.config, "O3", [pair[0]]);
              consumer("clean-candidate-consumer", {
                workspace,
                operationId,
                processes: [a.pid],
                outcome: "installed",
                observations: [
                  "exact-artifacts",
                  "clean-npm-registry",
                  "external-go-module",
                  "cli-compatible",
                ],
              });
            }
            mark("live post-migration revocation");
            const key = randomUUID();
            const result = await a.call("revoke", {
              actor: "operator",
              target: credential.sessionId,
              key,
            });
            assert.equal(result.status, "confirmed");
            const target = { credential, key, survivor };
            await verifyCutoff(lab, a, b, target, workspace);
            observe("older-reader-bypass", {
              workspace,
              operationId: key,
              processes,
              outcome: "refused",
              observations: ["old-readers-drained", "immediate-cutoffs"],
              receiptIds: [key],
            });
            return target;
          });
          const snapshot = await history(lab, workspace);
          mark("coordinated snapshot and restore");
          await restoreCompatible(lab, async (restored, url) => {
            mark("rollback reader refusal");
            await fenceOldReaders(restored, pair, legacy, url);
            await retained(restored, workspace, snapshot);
            mark("rollback access and audit");
            await openPair(restored, pair, async (a, b) => {
              await verifyCutoff(restored, a, b, cutoff, workspace);
              await retained(restored, workspace, snapshot);
              assert.equal(restored.graph.writes.length, writes);
              observe("rollback-rehearsal", {
                workspace,
                operationId: cutoff.key,
                processes: [a.pid, b.pid],
                outcome: "recovered",
                observations: ["no-old-writers", "no-weaker-revocation", "durable-state"],
                receiptIds: [cutoff.key, ...snapshot.receipts.keys()],
              });
            });
          });
        });
      },
      { installed: current },
    );
  } finally {
    if (previousMigrate === undefined) delete process.env.HEIMDALL_TEST_IDENTITY_MIGRATE;
    else process.env.HEIMDALL_TEST_IDENTITY_MIGRATE = previousMigrate;
  }
}
