import assert from "node:assert/strict";
import { fingerprint } from "../acceptance/qualification.mjs";

const workloads = [
  "single-check",
  "forty-individual-checks",
  "batch-at-limit",
  "batch-past-limit",
  "batch-forty-actions",
  "enriched-directory-traversal",
  "deepest-delegated-check",
];
const clients = ["typescript-promise", "typescript-effect", "go"];

// A failed or incomplete measurement cannot turn into a baseline by omitting
// a workload. Timing thresholds require repeatable reference runs first.
export function checkMetrics({ performanceBaseline: metrics }, candidate) {
  const wanted = new Set();
  for (const name of workloads)
    for (const sdk of clients)
      for (const mode of ["cold", "warm"]) wanted.add([name, sdk, mode].join("/"));
  for (const service of ["openfga", "postgres", "zitadel"])
    assert.equal(metrics.services[service].split("@")[1], candidate.services[service]);
  assert.deepEqual(metrics.settings, {
    concurrency: 1,
    coldSamples: 6,
    warmSamples: 20,
    warmupSamples: 3,
  });
  assert.equal(metrics.fixture.permissions, 40);
  assert.equal(metrics.fixture.permissionBatchLimit, 7);
  assert.equal(metrics.fixture.delegationDepth, 3);
  assert.equal(metrics.fixture.members, 4);
  assert.equal(metrics.fixture.directoryPageSize, 2);
  for (const series of metrics.results) {
    const key = [series.workload, series.sdk, series.temperature].join("/");
    assert(wanted.delete(key), "Unexpected or duplicate performance series");
    const count = metrics.settings[series.temperature + "Samples"];
    assert(Number.isSafeInteger(count) && count > 0 && series.samples === count);
    assert.equal(series.succeeded, count);
    const independent = series.workload === "forty-individual-checks";
    assert.equal(series.successfulAuthenticatedRequests, count * (independent ? 40 : 1));
    assert.deepEqual(series.errors, {});
    assert.deepEqual(series.warmupErrors, {});
    assert.equal(series.receiptsMatched, true);
    const { p50, p95, p99 } = series.successfulLatencyMs;
    assert(
      [
        p50,
        p95,
        p99,
        series.iterationsPerSecond,
        series.authenticatedRequestsPerSecond,
        series.resultsPerSecond,
      ].every((n) => Number.isFinite(n) && n > 0),
    );
    assert(p50 <= p95 && p95 <= p99);
    const { openfga, postgresAudit } = series.dependencies;
    assert(openfga.requests >= count);
    if (independent) assert.equal(openfga.requests, 40 * count);
    if (series.workload === "batch-forty-actions")
      assert.equal(openfga.routes["batch-check"], 6 * count);
    assert(postgresAudit.requests >= count);
    assert.equal(postgresAudit.completions, postgresAudit.requests);
    assert.equal(postgresAudit.queuedSiemDeliveries, 2 * postgresAudit.requests);
  }
  assert.equal(wanted.size, 0, "Incomplete performance baseline");
  return { candidateDigest: fingerprint(candidate), performanceBaseline: metrics };
}
