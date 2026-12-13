import assert from "node:assert/strict";
import test from "node:test";
import { candidatePlan, fingerprint } from "../acceptance/qualification.mjs";
import { inventory } from "./candidate.mjs";
import { attempt, bind, combine, jobs, runner } from "./provenance.mjs";

const env = {
  GITHUB_ACTIONS: "true",
  GITHUB_REPOSITORY: "techsavvyash/heimdall",
  GITHUB_SERVER_URL: "https://github.com",
  GITHUB_RUN_ID: "123",
  GITHUB_RUN_ATTEMPT: "2",
  GITHUB_SHA: "a".repeat(40),
};
const digest = "sha256:" + "1".repeat(64);
const observed = {
  commit: env.GITHUB_SHA,
  modelRevision: "model",
  schemaRevision: "schema",
  artifactDigests: { ts: digest, go: digest, cli: digest },
  services: {
    postgres: digest,
    zitadel: digest,
    openfga: digest,
    siem: digest,
    compose: "5.0.0",
    helm: "4.0.0",
    kubernetes: "1.35.8",
  },
};
const candidate = {
  ...observed,
  version: inventory.version,
  kind: "synthetic",
  runId: "gha-123-2",
  features: { sms: false, spiffe: true },
  inventoryDigest: fingerprint(inventory),
};
const plan = candidatePlan(inventory, candidate);
const fixture = { candidate, plan, observed };
const url = attempt(candidate, env);

function sample(job) {
  const ref = (i) => "test-" + String(i).padStart(32, "0");
  return {
    records: plan
      .filter((entry) => runner(entry) === job)
      .map(({ id, lane, expected }) => ({
        id,
        operationId: ref(1),
        scope: { product: ref(2), environment: ref(3), workspace: ref(4) },
        processes: lane.split("-").map((sdk, i) => ({ sdk, id: ref(i + 10) })),
        outcome: expected.outcome,
        receiptIds: [ref(6)],
        observations: Object.fromEntries(expected.observations.map((name) => [name, true])),
      })),
  };
}

test("each required result belongs to one runner and one attempt", () => {
  assert.equal(plan.length, 948);
  const submissions = Object.fromEntries(
    jobs.map((job) => [job, bind(job, fixture, url, [sample(job)])]),
  );
  assert.equal(combine(fixture, url, submissions).records.length, plan.length);
  assert.throws(() => combine(fixture, url + "3", submissions));
  for (const change of [
    { GITHUB_RUN_ATTEMPT: "3" },
    { GITHUB_SHA: "b".repeat(40) },
    { GITHUB_ACTIONS: "" },
    { GITHUB_REPOSITORY: "untrusted/other" },
  ]) {
    assert.throws(() => attempt(candidate, { ...env, ...change }));
  }
  const swapped = { ...submissions, helm: submissions.compose, compose: submissions.helm };
  assert.throws(() => combine(fixture, url, swapped), /misplaced/);
  submissions.helpers.records[0].candidateDigest = digest;
  assert.throws(() => combine(fixture, url, submissions), /mismatched candidate/);
  delete submissions.helpers;
  assert.throws(() => combine(fixture, url, submissions));
});

test("rejects misplaced, replayed, incomplete or unsanitized observations", () => {
  const check = (...reports) => bind("helm", fixture, url, reports);
  assert.throws(() => check(sample("compose")), /misplaced/);
  assert.throws(() => check(sample("helm"), sample("helm")), /Duplicate/);
  const missing = sample("helm");
  missing.records.pop();
  assert.throws(() => check(missing), /Missing/);
  for (const change of [
    { operationId: "unredacted" },
    { status: "passed" },
    { outcome: "unexpected" },
    { observations: {} },
    { source: "live" },
  ]) {
    const report = sample("helm");
    Object.assign(report.records[0], change);
    assert.throws(() => check(report));
  }
});

test("tooling, server version, source and byte differences invalidate the observation", () => {
  for (const difference of [
    { services: { ...observed.services, kubernetes: "1.34.0" } },
    { services: { ...observed.services, helm: "3.0.0" } },
    { schemaRevision: "another" },
    { commit: "f".repeat(40) },
    { artifactDigests: { ...observed.artifactDigests, cli: "sha256:" + "2".repeat(64) } },
  ]) {
    const wrong = { ...fixture, observed: { ...observed, ...difference } };
    assert.throws(() => bind("helm", wrong, url, [sample("helm")]), /differs/);
  }
});
