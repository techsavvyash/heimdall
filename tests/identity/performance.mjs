import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { inTransaction } from "../../deploy/local/database.mjs";
import { pairLab } from "./authority-host.mjs";
import { activate, withIdentityLab } from "./lab.mjs";
import { performanceFixture, performanceWorkloads } from "./performance-fixture.mjs";
import { policyOptions } from "./policy-host.mjs";

const lanes = [
  { name: "typescript-promise", sdk: "ts", effect: false },
  { name: "typescript-effect", sdk: "ts", effect: true },
  { name: "go", sdk: "go", effect: false },
];
const settings = { concurrency: 1, coldSamples: 6, warmSamples: 20, warmupSamples: 3 };
// Roughly 9,200 completed decisions require two durable events and a retained
// decision identity each. Allow room for authentication, fixture writes and
// reservations held simultaneously by the largest snapshot.
const auditBudget = { events: 32000, deliveries: 36000, retainedRows: 50000 };
const categories = new Set([
  "unauthenticated",
  "forbidden",
  "invalid_argument",
  "not_found",
  "conflict",
  "unavailable",
  "deadline_exceeded",
  "cancelled",
  "audit_unavailable",
  "outcome_unknown",
  "unexpected",
]);
const graphRoutes = new Set([
  "check",
  "batch-check",
  "list-objects",
  "streamed-list-objects",
  "list-users",
  "read",
  "write",
]);
const pins = JSON.parse(
  readFileSync(new URL("../../deploy/verification/versions.json", import.meta.url)),
);
const round = (value) => Math.round(value * 1000) / 1000;

function category(error) {
  if (categories.has(error?.actual)) return error.actual;
  if (error?.code === "ERR_ASSERTION" && error.message.includes("worker ended"))
    return "worker_exit";
  return error?.code === "ERR_ASSERTION" ? "assertion" : "unexpected";
}

function source(error) {
  return String(error?.stack ?? "")
    .split("\n")
    .map((line) => /tests\/identity\/(performance(?:-fixture)?\.mjs:\d+:\d+)\)?$/.exec(line)?.[1])
    .find(Boolean);
}

function percentiles(values) {
  const ordered = values.toSorted((a, b) => a - b);
  const rank = (fraction) =>
    ordered.length ? round(ordered[Math.ceil(ordered.length * fraction) - 1]) : null;
  return { p50: rank(0.5), p95: rank(0.95), p99: rank(0.99) };
}

async function configureAuditBudget(lab) {
  // Only this disposable benchmark uses these limits. Keep the upgrade
  // receipts consistent with the runtime ledger and leave all charges intact.
  await inTransaction(lab.sql, async (client) => {
    const payload = await client.query(
      `WITH revised AS (
        UPDATE heimdall_capacity.policy
           SET event_limit=GREATEST(event_limit,$1::bigint),
               delivery_limit=GREATEST(delivery_limit,$2::bigint)
         WHERE singleton RETURNING event_limit,delivery_limit
      )
      UPDATE heimdall_capacity.upgrade
         SET event_limit=revised.event_limit,delivery_limit=revised.delivery_limit
        FROM revised WHERE singleton`,
      [auditBudget.events, auditBudget.deliveries],
    );
    const retention = await client.query(
      `WITH revised AS (
        UPDATE heimdall_retention.capacity
           SET row_limit=GREATEST(row_limit,$1::bigint),
               byte_limit=GREATEST(byte_limit,$1::bigint*8192)
         WHERE singleton RETURNING row_limit,byte_limit
      )
      UPDATE heimdall_retention.upgrade
         SET row_limit=revised.row_limit,byte_limit=revised.byte_limit
        FROM revised WHERE singleton`,
      [auditBudget.retainedRows],
    );
    assert.equal(payload.rowCount, 1);
    assert.equal(retention.rowCount, 1);
  });
}

async function auditCapacity(lab) {
  const { rows } = await lab.sql.query(
    `SELECT (p.used_events+p.reserved_events) AS "eventsAllocated",
            p.event_limit AS "eventLimit",
            (p.used_deliveries+p.reserved_deliveries) AS "deliveriesAllocated",
            p.delivery_limit AS "deliveryLimit",
            (p.used_bytes+p.reserved_bytes) AS "payloadBytesAllocated",
            p.byte_limit AS "payloadByteLimit",
            (r.used_rows+r.reserved_rows) AS "retainedRowsAllocated",
            LEAST(r.row_limit,r.byte_limit/8192) AS "retainedRowLimit"
     FROM heimdall_capacity.policy p JOIN heimdall_retention.capacity r USING (singleton)
     WHERE singleton`,
  );
  assert.equal(rows.length, 1);
  return Object.fromEntries(Object.entries(rows[0]).map(([key, value]) => [key, Number(value)]));
}

async function auditCounts(lab, workspace) {
  const { productId, environment } = lab.options.config;
  const { rows } = await lab.sql.query(
    `SELECT count(*) FILTER (WHERE i.kind='request')::int AS requests,
        count(*) FILTER (WHERE i.kind='terminal')::int AS completions,
        count(d.event_id)::int AS "queuedSiemDeliveries"
     FROM heimdall_retention.event_identities i
     JOIN heimdall.audit_events e USING (product_id,environment,event_id)
     LEFT JOIN heimdall.audit_deliveries d USING (product_id,environment,event_id)
     WHERE (i.product_id,i.environment,i.tenant_id)=($1,$2,$3)
       AND i.kind IN ('request','terminal') AND (d.sink_id='siem' OR d.sink_id IS NULL)`,
    [productId, environment, workspace],
  );
  return rows[0];
}

function collect(lab, workload) {
  const errors = {};
  const warmupErrors = {};
  const errorLocations = {};
  const graph = { requests: 0, routes: {}, batchSizes: {} };
  const timings = [];
  let elapsed = 0;
  let outputs = 0;
  let decisions = 0;
  function tally(error, counts) {
    const kind = category(error);
    counts[kind] = (counts[kind] ?? 0) + 1;
    errorLocations[kind] ??= source(error);
  }
  async function sample(run, worker) {
    const { requests, batches } = lab.graph;
    const fromRequest = requests.length;
    const fromBatch = batches.length;
    let duration;
    try {
      const start = performance.now();
      let result;
      try {
        result = await run(worker);
      } finally {
        duration = performance.now() - start;
        elapsed += duration;
      }
      const trace = requests.slice(fromRequest);
      const sizes = batches.slice(fromBatch);
      if (workload.depCounts) {
        assert.deepEqual(sizes, workload.depCounts.batches);
        assert.equal(
          trace.filter((path) => path.endsWith("/check")).length,
          workload.depCounts.checks,
        );
        assert.equal(trace.filter((path) => path.endsWith("/batch-check")).length, sizes.length);
        assert.equal(trace.length, workload.depCounts.checks + sizes.length);
      } else {
        assert(trace.length > 0, "Expected live OpenFGA dependency");
      }
      assert(!trace.some((path) => path.endsWith("/write")), "Protected read changed graph state");
      timings.push(duration);
      outputs += result.results;
      decisions += result.decisions;
    } catch (error) {
      tally(error, errors);
    } finally {
      for (const path of requests.slice(fromRequest)) {
        const suffix = path.split("/").at(-1);
        const route = graphRoutes.has(suffix) ? suffix : "other";
        graph.requests++;
        graph.routes[route] = (graph.routes[route] ?? 0) + 1;
      }
      for (const size of batches.slice(fromBatch))
        graph.batchSizes[size] = (graph.batchSizes[size] ?? 0) + 1;
    }
  }
  return {
    sample,
    async warmup(run, worker) {
      try {
        await run(worker);
      } catch (error) {
        tally(error, warmupErrors);
      }
    },
    report(planned, before, after) {
      const persisted = Object.fromEntries(
        Object.keys(before).map((key) => [key, after[key] - before[key]]),
      );
      const receiptsMatched =
        timings.length === planned &&
        persisted.requests === decisions &&
        persisted.completions === decisions &&
        persisted.queuedSiemDeliveries === decisions * 2;
      const seconds = elapsed / 1000;
      return {
        samples: planned,
        succeeded: timings.length,
        errors,
        warmupErrors,
        errorLocations,
        receiptsMatched,
        elapsedMs: round(elapsed),
        successfulLatencyMs: percentiles(timings),
        requestsPerSecond: seconds ? round(timings.length / seconds) : 0,
        resultsPerSecond: seconds ? round(outputs / seconds) : 0,
        dependencies: { openfga: graph, postgresAudit: persisted },
      };
    },
  };
}

async function withWorker(lab, options, lane, use) {
  const worker = lab.open(lane.sdk);
  try {
    await worker.call("init", { options, effect: lane.effect });
    return await use(worker);
  } finally {
    await worker.close();
  }
}

async function measure(ctx, options, workload, lane, temperature, run) {
  const { lab, workspace } = ctx;
  const series = collect(lab, workload);
  const count = temperature === "cold" ? settings.coldSamples : settings.warmSamples;
  let before;
  if (temperature === "cold") {
    before = await auditCounts(lab, workspace);
    for (let i = 0; i < count; i++)
      await withWorker(lab, options, lane, (worker) => series.sample(run, worker));
  } else {
    await withWorker(lab, options, lane, async (worker) => {
      for (let i = 0; i < settings.warmupSamples; i++) await series.warmup(run, worker);
      before = await auditCounts(lab, workspace);
      for (let i = 0; i < count; i++) await series.sample(run, worker);
    });
  }
  const report = series.report(count, before, await auditCounts(lab, workspace));
  const {
    succeeded,
    samples,
    receiptsMatched,
    errors,
    warmupErrors,
    errorLocations,
    dependencies,
  } = report;
  console.error(
    "Performance series " +
      JSON.stringify({
        sdk: lane.name,
        workload: workload.name,
        temperature,
        passed: succeeded,
        expected: samples,
        receiptsMatched,
        errors,
        warmupErrors,
        errorLocations,
        dependencies,
        auditCapacity: await auditCapacity(lab),
      }),
  );
  return { sdk: lane.name, workload: workload.name, temperature, ...report };
}

let stage = "startup";
try {
  const baseline = await withIdentityLab(
    false,
    (step) => {
      if (step !== "checked") stage = step;
    },
    async (lab) => {
      await activate(lab);
      stage = "configure benchmark audit capacity";
      await configureAuditBudget(lab);
      stage = "enable authority and policy storage";
      await lab.db.activateAuthority();
      await lab.db.activatePolicies();
      const configured = policyOptions(lab);
      return pairLab(
        lab,
        ["ts", "go"],
        async (base) => {
          stage = "seed fixed workspace";
          const ctx = await performanceFixture(base);
          const options = { ...configured, directoryAgent: ctx.robot.agentSubject };
          const delegationDepth = configured.authority.delegation.maxDepth;
          const results = [];
          for (const [index, workload] of performanceWorkloads(ctx, delegationDepth).entries()) {
            stage = workload.name;
            const run = await workload.prepare();
            for (const temperature of ["cold", "warm"]) {
              for (let offset = 0; offset < lanes.length; offset++) {
                const lane = lanes[(index + offset) % lanes.length];
                stage = [workload.name, lane.name, temperature].join(" ");
                results.push(await measure(ctx, options, workload, lane, temperature, run));
              }
            }
          }
          return {
            settings,
            auditBudget,
            fixture: {
              permissions: lab.options.manifest.permissions.length,
              members: ctx.members.size,
              directoryPageSize: 2,
              permissionBatchLimit: 7,
              delegationDepth,
              manifestVersion: lab.options.manifest.version,
              modelHash: lab.graph.expected.modelHash,
            },
            results,
          };
        },
        configured,
      );
    },
    { resources: "policy" },
  );
  console.log(
    JSON.stringify({
      performanceBaseline: {
        runtime: {
          node: process.versions.node,
          go: execFileSync("go", ["env", "GOVERSION"], { encoding: "utf8" }).trim(),
          platform: process.platform,
          architecture: process.arch,
          availableParallelism: availableParallelism(),
        },
        services: Object.fromEntries(
          ["openfga", "postgres", "zitadel"].map((service) => [service, pins[service].image]),
        ),
        sampling: {
          cold: "First measured request in a freshly initialized worker",
          warm: "Repeated requests in one worker after untimed warmup",
          timing:
            "Authentication, SDK operations, worker IPC and result checks. Excludes setup, audit inspection and worker startup",
          latency: "Nearest-rank percentiles of successful requests",
          throughput: "Successful requests or returned items divided by total measured time",
        },
        ...baseline,
      },
    }),
  );
  if (
    baseline.results.some(
      ({ errors, warmupErrors, receiptsMatched }) =>
        Object.keys(errors).length || Object.keys(warmupErrors).length || !receiptsMatched,
    )
  )
    process.exitCode = 1;
} catch (error) {
  console.error(
    "Performance baseline failed during " + stage,
    category(error),
    source(error) ?? "",
  );
  process.exitCode = 1;
}
