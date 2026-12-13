import assert from "node:assert/strict";
import test from "node:test";
import { checkMetrics } from "./metrics.mjs";
import { fingerprint } from "../acceptance/qualification.mjs";

const candidate = {
  kind: "synthetic",
  services: { postgres: "pg", openfga: "fga", zitadel: "id" },
};

function fixture() {
  const results = [];
  for (const workload of [
    "single-check",
    "forty-individual-checks",
    "batch-at-limit",
    "batch-past-limit",
    "batch-forty-actions",
    "enriched-directory-traversal",
    "deepest-delegated-check",
  ])
    for (const sdk of ["typescript-promise", "typescript-effect", "go"])
      for (const temperature of ["cold", "warm"]) {
        const count = temperature === "cold" ? 6 : 20;
        const requests = (workload === "forty-individual-checks" ? 40 : 1) * count;
        results.push({
          workload,
          sdk,
          temperature,
          samples: count,
          succeeded: count,
          successfulAuthenticatedRequests: requests,
          errors: {},
          warmupErrors: {},
          receiptsMatched: true,
          authenticatedRequestsPerSecond: 1,
          iterationsPerSecond: 1,
          resultsPerSecond: 1,
          successfulLatencyMs: { p50: 10, p95: 20, p99: 21 },
          dependencies: {
            openfga: { requests, routes: { "batch-check": 6 * count } },
            postgresAudit: { requests, completions: requests, queuedSiemDeliveries: requests * 2 },
          },
        });
      }
  return {
    performanceBaseline: {
      settings: { concurrency: 1, coldSamples: 6, warmSamples: 20, warmupSamples: 3 },
      services: { postgres: "db@pg", openfga: "graph@fga", zitadel: "issuer@id" },
      fixture: {
        permissions: 40,
        permissionBatchLimit: 7,
        members: 4,
        directoryPageSize: 2,
        delegationDepth: 3,
      },
      results,
    },
  };
}

test("metrics require the complete cold and warm matrix with matching durable audit counts", () => {
  const full = fixture();
  assert.equal(checkMetrics(full, candidate).candidateDigest, fingerprint(candidate));
  for (const change of [
    (rows) => rows.pop(),
    (rows) => {
      rows.find((s) => s.workload === "forty-individual-checks").successfulAuthenticatedRequests =
        6;
    },
    (rows) => {
      rows.find((s) => s.workload === "batch-forty-actions").dependencies.openfga.routes[
        "batch-check"
      ] += 1;
    },
    (rows) => rows.push(rows[0]),
    (rows) => {
      rows[0].successfulLatencyMs.p99 = 0;
    },
    (rows) => {
      rows[0].succeeded = 1;
    },
    (rows) => {
      rows[0].warmupErrors = { unavailable: 1 };
    },
    (rows) => {
      rows[0].dependencies.postgresAudit.queuedSiemDeliveries = 3;
    },
    (rows) => {
      rows[0].dependencies.openfga.requests = 0;
    },
  ]) {
    const partial = fixture();
    change(partial.performanceBaseline.results);
    assert.throws(() => checkMetrics(partial, candidate));
  }
});
