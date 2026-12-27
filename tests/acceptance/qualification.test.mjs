import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { candidatePlan, compareResults, fingerprint, validateInventory } from "./qualification.mjs";

const root = new URL("../../", import.meta.url);
const inventory = JSON.parse(
  readFileSync(new URL("contracts/requirements/v0.6.json", root), "utf8"),
);
const matrix = readFileSync(new URL("docs/content/review/delivery/scenarios.md", root), "utf8");
const scenarioIds = [...matrix.matchAll(/^\| ([IAPO][1-9]\d*) \|/gm)].map((match) => match[1]);

function demo(features = { sms: false, spiffe: false }) {
  const candidate = {
    version: inventory.version,
    kind: "synthetic",
    runId: "qualification-test",
    commit: "1".repeat(40),
    inventoryDigest: fingerprint(inventory),
    artifactDigests: {
      ts: "sha256:" + "2".repeat(64),
      go: "sha256:" + "3".repeat(64),
      cli: "sha256:" + "4".repeat(64),
    },
    modelRevision: "example-model",
    schemaRevision: "example-schema",
    services: {
      postgres: "1.2.3",
      openfga: "1.2.3",
      zitadel: "1.2.3",
      siem: "1.2.3",
      compose: "1.2.3",
      helm: "1.2.3",
      kubernetes: "1.2.3",
    },
    features,
  };
  const candidateDigest = fingerprint(candidate);
  // Deliberately simulated evidence. The release CLI rejects this candidate.
  const records = candidatePlan(inventory, candidate).map((entry) => ({
    id: entry.id,
    candidateDigest,
    status: "passed",
    source: entry.source,
    provenance: {
      commit: candidate.commit,
      artifactDigests: { ...candidate.artifactDigests },
      modelRevision: candidate.modelRevision,
      schemaRevision: candidate.schemaRevision,
      services: Object.fromEntries(entry.services.map((name) => [name, candidate.services[name]])),
    },
    operationId: "demo-operation",
    scope: { product: "test-ledger", environment: "test-isolated", workspace: "test-north" },
    runLink: "https://example.invalid/test-run",
    processes: entry.lane.split("-").map((sdk, index) => ({ sdk, id: "demo-process-" + index })),
    outcome: entry.expected.outcome,
    observations: Object.fromEntries(entry.expected.observations.map((name) => [name, true])),
    receiptIds: ["demo-receipt"],
  }));
  return { candidate, results: { records } };
}

test("reviewed scenarios have an inventory, with valid phases and unique case names", () => {
  assert.equal(scenarioIds.length, 30);
  assert.doesNotThrow(() => validateInventory(inventory, scenarioIds));
  assert.throws(
    () => validateInventory({ ...inventory, version: inventory.version + "1" }, scenarioIds),
    /Expected inventory/,
  );
  const missing = structuredClone(inventory);
  missing.scenarios.pop();
  assert.throws(() => validateInventory(missing, scenarioIds), /Missing scenarios O5/);
  const duplicate = structuredClone(inventory);
  duplicate.scenarios[0].cases.push(duplicate.scenarios[0].cases[0]);
  assert.throws(() => validateInventory(duplicate, scenarioIds), /duplicate case I1.custom-login/);
  duplicate.scenarios[0].cases.pop();
  duplicate.scenarios[0].phase = 5;
  assert.throws(() => validateInventory(duplicate, scenarioIds), /Wrong delivery phase for I1/);
});

test("all four independent process pairs are required for every immediate revocation profile", () => {
  const { candidate } = demo();
  const entries = candidatePlan(inventory, candidate);
  const actual = entries
    .filter((entry) => entry.id.startsWith("I6.first-post-commit-request/"))
    .map((entry) => entry.id);
  const expected = [];
  for (const profile of [
    "browser",
    "native",
    "cli",
    "bearer",
    "agent",
    "delegated",
    "saml",
    "oidc",
  ]) {
    for (const pair of ["ts-ts", "ts-go", "go-ts", "go-go"]) {
      expected.push(`I6.first-post-commit-request/issuer/${profile}/${pair}`);
    }
  }
  assert.deepEqual(actual.sort(), expected.sort());
  const pureBoundary = entries.filter((entry) =>
    entry.id.startsWith("P7.safe-integer-boundaries/"),
  );
  assert.equal(pureBoundary.length, 8);
  assert.deepEqual(new Set(pureBoundary.map((entry) => entry.lane)), new Set(["ts", "go"]));
});

test("optional capability switches require positive proof or refusal, while enterprise proof remains mandatory", () => {
  const off = demo();
  const on = demo({ sms: true, spiffe: true });
  const disabled = new Set(off.results.records.map(({ id }) => id));
  const enabled = new Set(on.results.records.map(({ id }) => id));
  for (const id of [
    "I7.sms-unavailable/issuer/sms-disabled/ts",
    "A7.unsupported-spiffe-activation/issuer/spiffe-disabled/go",
  ]) {
    assert.ok(disabled.has(id));
    assert.ok(!enabled.has(id));
  }
  for (const id of [
    "I1.sms-delivery-and-expiry/issuer/sms-enabled/ts-go",
    "A7.spiffe-wrong-trust-domain/issuer/spiffe-enabled/go-ts",
  ]) {
    assert.ok(enabled.has(id));
    assert.ok(!disabled.has(id));
  }
  for (const id of [
    "I3.target-sso-switch/issuer/saml/go-ts",
    "I3.scim-user-disable/issuer/oidc/ts-go",
  ]) {
    assert.ok(disabled.has(id));
    assert.ok(enabled.has(id));
  }
});

test("a complete simulated run compares successfully and one removed result fails", () => {
  const { candidate, results } = demo();
  assert.deepEqual(compareResults(inventory, candidate, results), { required: 942, failures: [] });
  results.records.reverse();
  assert.deepEqual(compareResults(inventory, candidate, results), { required: 942, failures: [] });
  const id = "I6.first-post-commit-request/issuer/native/go-ts";
  results.records.splice(
    results.records.findIndex((result) => result.id === id),
    1,
  );
  assert.deepEqual(compareResults(inventory, candidate, results), {
    required: 942,
    failures: ["Missing result " + id],
  });
});

test("the release CLI rejects simulated evidence even when complete", (context) => {
  const dir = mkdtempSync(join(tmpdir(), "heimdall-acceptance-"));
  context.after(() => rmSync(dir, { recursive: true }));
  const candidatePath = join(dir, "candidate.json");
  const resultsPath = join(dir, "results.json");
  const { candidate, results } = demo();
  writeFileSync(candidatePath, JSON.stringify(candidate));
  writeFileSync(resultsPath, JSON.stringify(results));
  const response = spawnSync(
    process.execPath,
    [fileURLToPath(new URL("./check.mjs", import.meta.url)), "qualify", candidatePath, resultsPath],
    { encoding: "utf8" },
  );
  assert.equal(response.status, 1);
  assert.match(response.stderr, /synthetic runs cannot qualify/);
});

test("terminal states and reruns cannot silently supply passing evidence", () => {
  const { candidate, results } = demo();
  results.records.push(structuredClone(results.records[0]), {
    ...results.records[0],
    id: "unregistered",
  });
  for (const [index, status] of ["skipped", "failed", "flaky", "inconclusive"].entries())
    results.records[index].status = status;
  const { failures } = compareResults(inventory, candidate, results);
  assert.equal(failures.length, 6);
  assert.equal(failures.filter((failure) => failure.includes("status must be passed")).length, 4);
  assert.ok(failures.includes(results.records[0].id + ": duplicate result"));
  assert.ok(failures.includes("Unexpected result unregistered"));
});

test("results from a previous candidate or changed revisions are stale", () => {
  const { candidate, results } = demo();
  candidate.runId = "new-attempt";
  assert.equal(
    compareResults(inventory, candidate, results).failures.filter((failure) =>
      failure.includes("stale"),
    ).length,
    942,
  );
  const changed = structuredClone(inventory);
  changed.scenarios[0].cases[0].expected.observations.push("new-assertion");
  assert.throws(() => compareResults(changed, candidate, results), /stale inventory digest/);
  candidate.runId = "qualification-test";
  const [result] = results.records;
  result.provenance.services.zitadel = "4.0.0";
  assert.match(compareResults(inventory, candidate, results).failures[0], /service pin differs/);
  result.provenance.services.zitadel = candidate.services.zitadel;
  result.provenance.artifactDigests.go = result.provenance.artifactDigests.ts;
  assert.match(compareResults(inventory, candidate, results).failures[0], /artifact.*differs/);
});

test("fixtures, one process or the wrong process order cannot fill a live pair", () => {
  const { candidate, results } = demo();
  const target = results.records.find(
    ({ id }) => id === "I6.first-post-commit-request/issuer/native/go-ts",
  );
  target.source = "fixture";
  assert.match(compareResults(inventory, candidate, results).failures[0], /wrong evidence source/);
  target.source = "live";
  target.processes.reverse();
  assert.match(
    compareResults(inventory, candidate, results).failures[0],
    /distinct processes in SDK order go-ts/,
  );
  target.processes.reverse();
  target.processes[1].id = target.processes[0].id;
  assert.match(compareResults(inventory, candidate, results).failures[0], /distinct processes/);
});

test("a passed status cannot replace observed outcomes, side effects or audit receipts", () => {
  const { candidate, results } = demo();
  const target = results.records.find(
    ({ id }) => id === "P10.cross-replica-membership-removal/issuer/standard/ts-go",
  );
  target.outcome = "authorized";
  assert.match(
    compareResults(inventory, candidate, results).failures[0],
    /unexpected observed outcome/,
  );
  target.outcome = "forbidden";
  target.observations["no-write"] = false;
  assert.match(
    compareResults(inventory, candidate, results).failures[0],
    /failed independent observations/,
  );
  target.observations["no-write"] = true;
  target.receiptIds = [];
  assert.match(
    compareResults(inventory, candidate, results).failures[0],
    /redacted receipt references/,
  );
});

test("run links cannot carry credentials or query strings", () => {
  const { candidate, results } = demo();
  results.records[0].runLink = "https://user:secret@example.invalid/run";
  results.records[1].runLink = "https://example.invalid/run?secret=value";
  assert.equal(
    compareResults(inventory, candidate, results).failures.filter((failure) =>
      failure.includes("sanitized"),
    ).length,
    2,
  );
});
