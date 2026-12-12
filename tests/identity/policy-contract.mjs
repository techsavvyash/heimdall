import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evidence } from "../acceptance/evidence.mjs";
import { worker } from "../bindings/lab.mjs";
import { batchContract } from "./policy-batch-contract.mjs";

const fixture = JSON.parse(
  readFileSync(new URL("../../contracts/fixtures/portable-policy.json", import.meta.url)),
);
const yaml = readFileSync(
  new URL("../../contracts/fixtures/portable-policy.yaml", import.meta.url),
  "utf8",
);
const { digest, declarations, scope, subjects, nowMillis } = fixture;
const deadline = fixture.runs.find((sample) => sample.name === "at-exact-deadline");
const initial = fixture.runs.find((sample) => sample.name === "mixed-equal-limit");
const runs = [
  ...fixture.runs,
  { ...deadline, name: "after-exact-deadline", clockOffset: 1 },
  {
    ...initial,
    name: "resolver-refreshed-to-deny",
    actorLimit: initial.actorLimit - 1,
    allowed: false,
    bindingDigest: undefined,
  },
  { ...initial, name: "missing-executor-limit", actorLimit: undefined, error: "unavailable" },
];

async function request(p, input) {
  const key = randomUUID();
  const result = await p.request({}, { op: "policy.contract", key, input });
  assert.equal(result.operationId, key);
  assert.equal(result.digest, digest);
  return result;
}

function attest(results, p, profile, observed, reference) {
  const { samples, operationId, canonicalJSON } = observed;
  assert.equal(canonicalJSON, reference);
  assert.equal(samples.length, runs.length);
  const byName = new Map(samples.map((sample) => [sample.name, sample]));
  for (const sample of runs) {
    const result = byName.get(sample.name);
    assert.equal(result.clock, nowMillis + (sample.clockOffset ?? 0));
    assert.equal(result.error, sample.error, sample.name);
    if (sample.error) assert.equal(result.allowed, undefined, sample.name);
    else {
      assert.equal(result.allowed, sample.allowed, sample.name);
      assert.match(result.bindingDigest, /^[a-f0-9]{64}$/);
      if (sample.bindingDigest) assert.equal(result.bindingDigest, sample.bindingDigest);
    }
  }
  const [recordP2, recordP7] = ["P2", "P7"].map((scenario) =>
    results.observer(scope, scenario, [p.language], "contract", profile),
  );
  const record = (observer, name, outcome, observations) =>
    observer(name, {
      operationId,
      workspace: scope.workspaceId,
      processes: [p.pid],
      outcome,
      observations,
    });

  record(recordP2, "authoring-equivalence", "parity", [
    "same-canonical-model",
    "same-decisions",
    "same-errors",
  ]);
  const allowed = byName.get("mixed-equal-limit");
  const perCall = byName.get("changed-per-call");
  const resolver = byName.get("resolver-refreshed-to-deny");
  const reads = [
    ["actor", subjects.actor.id],
    ["authority", subjects.authority.id],
  ];
  for (const sample of [allowed, perCall, resolver]) assert.deepEqual(sample.lookups, reads);
  assert.notEqual(allowed.bindingDigest, perCall.bindingDigest);
  assert.notEqual(allowed.bindingDigest, resolver.bindingDigest);
  assert.equal(allowed.allowed, true);
  assert.equal(perCall.allowed, false);
  assert.equal(resolver.allowed, false);
  record(recordP2, "changing-trusted-facts", "parity", [
    "per-call-values",
    "resolver-values",
    "combined-values",
    "fresh-on-every-call",
  ]);
  const missing = byName.get("missing-fact-under-negation");
  assert.deepEqual(missing.checks, [["workspace", "authority", subjects.authority.id, false]]);
  assert.equal(missing.error, "forbidden");
  record(recordP2, "missing-facts-under-negation", missing.error, ["no-implicit-allow"]);
  for (const name of ["minimum", "maximum"]) assert.equal(byName.get(name)?.allowed, true);
  for (const name of ["below-minimum", "above-maximum"])
    assert.equal(byName.get(name)?.error, "invalid_argument");
  record(recordP7, "safe-integer-boundaries", "parity", [
    "integer-min-max",
    "unsafe-values-refused",
  ]);
  assert.deepEqual(observed.timestamps, [digest, digest, digest]);
  assert.equal(observed.timestampError, "invalid_argument");
  assert.equal(byName.get("before-exact-deadline").allowed, true);
  assert.equal(byName.get("at-exact-deadline").allowed, false);
  assert.equal(byName.get("after-exact-deadline").allowed, false);
  record(recordP7, "timestamp-precision", "parity", ["utc-milliseconds", "exact-deadline"]);
  record(recordP7, "missing-attribute", "parity", ["no-negated-missing-allow"]);
  assert.deepEqual(allowed.checks, [
    ["workspace", "authority", subjects.authority.id, false],
    ["role", "actor", subjects.actor.id, false],
    ["relation", "actor", subjects.actor.id, true],
  ]);
  assert.deepEqual(byName.get("missing-executor-limit").lookups, [["actor", subjects.actor.id]]);
  assert.equal(byName.get("no-initiator-fallback").error, "forbidden");
  record(recordP7, "subject-selection", "parity", ["explicit-actor-subject", "no-mode-fallback"]);
}

const temp = mkdtempSync(join(tmpdir(), "heimdall-policy-contract-"));
const workers = [];
try {
  const processMode = process.argv[2] === "--process";
  const paths = {
    ts: "sdk/typescript/test/fixtures/identity-worker.mjs",
    go: processMode ? "/app/identity-go" : join(temp, "policy-worker"),
  };
  if (!processMode)
    execFileSync(
      "go",
      ["build", "-mod=readonly", "-trimpath", "-o", paths.go, "./testdata/identity-worker"],
      {
        cwd: "sdk/go",
      },
    );
  for (const language of ["ts", "go"])
    workers.push({ language, ...worker(language, paths, "", 18000) });
  const native = {};
  for (const p of workers) {
    const profile = p.language + "-builder";
    native[profile] = (await request(p, { profile, declarations })).canonicalJSON;
  }
  assert.equal(native["ts-builder"], native["go-builder"]);
  const results = evidence();
  for (const p of workers)
    for (const [profile, source] of Object.entries({ json: fixture.source, yaml, ...native })) {
      const observed = await request(p, {
        source,
        profile,
        declarations,
        scope,
        subjects,
        nowMillis,
        runs,
      });
      attest(results, p, profile, observed, native["ts-builder"]);
    }
  await batchContract(results, workers);
  console.log(
    JSON.stringify({
      policyContractRecords: results.finish(process.env.HEIMDALL_POLICY_CONTRACT_EVIDENCE, 62),
    }),
  );
} finally {
  try {
    await Promise.all(workers.map((p) => p.close()));
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
