import assert from "node:assert/strict";
import { compareEvidence, compareResults, fingerprint } from "../acceptance/qualification.mjs";
import { inventory } from "./candidate.mjs";

// Each case belongs to exactly one runner. A valid observation submitted by
// another runner must still be rejected, including when totals agree.
export function runner({ id, environment, scenario, profile }) {
  if (scenario === "O2") return environment;
  if (scenario === "O3") return "upgrade";
  if (scenario === "O4") return "helpers";
  if (scenario === "O1" || scenario === "O5") return "operations";
  if (
    scenario.startsWith("A") ||
    (scenario === "I6" && ["bearer", "agent", "delegated"].includes(profile))
  )
    return "authority";
  if (scenario.startsWith("P") && scenario !== "P5") return "policy";
  if (["saml", "oidc", "scim-only"].includes(profile)) return "enterprise";
  if (["I1", "I7", "I8"].includes(scenario) || id.startsWith("I2.public-admission/"))
    return "browser";
  if (["I2", "I4", "I5", "I6", "P5"].includes(scenario)) return "identity";
  throw new Error("No runner for " + id);
}

export const jobs = [
  "identity",
  "browser",
  "enterprise",
  "authority",
  "policy",
  "operations",
  "helpers",
  "upgrade",
  "compose",
  "helm",
];

export function attempt(candidate, env) {
  assert.equal(env.GITHUB_ACTIONS, "true", "Release attestations require the CI run");
  assert.equal(env.GITHUB_SERVER_URL, "https://github.com");
  assert.equal(env.GITHUB_REPOSITORY, "techsavvyash/heimdall");
  assert.match(env.GITHUB_RUN_ID, /^[1-9]\d*$/);
  assert.match(env.GITHUB_RUN_ATTEMPT, /^[1-9]\d*$/);
  assert.equal(env.GITHUB_SHA, candidate.commit);
  assert.equal(candidate.runId, "gha-" + env.GITHUB_RUN_ID + "-" + env.GITHUB_RUN_ATTEMPT);
  return [
    env.GITHUB_SERVER_URL,
    env.GITHUB_REPOSITORY,
    "actions/runs",
    env.GITHUB_RUN_ID,
    "attempts",
    env.GITHUB_RUN_ATTEMPT,
  ].join("/");
}

const rawKeys = [
  "id",
  "observations",
  "operationId",
  "outcome",
  "processes",
  "receiptIds",
  "scope",
];
const redacted = /^test-[a-f0-9]{32}$/;

function recordsFor(job, plan) {
  assert(jobs.includes(job));
  const rows = plan.filter((row) => runner(row) === job);
  assert(rows.length > 0);
  return new Map(rows.map((row) => [row.id, row]));
}

// Only fresh files written by a successful process enter here. The runner
// never supplies its own status, proof source, artifact pins or run link.
export function bind(job, { candidate, plan, observed }, runLink, reports) {
  const pending = recordsFor(job, plan);
  const candidateDigest = fingerprint(candidate);
  const records = [];
  for (const report of reports) {
    assert.deepEqual(Object.keys(report), ["records"]);
    assert(Array.isArray(report.records) && report.records.length);
    for (const row of report.records) {
      assert.deepEqual(Object.keys(row).sort(), rawKeys);
      const expected = pending.get(row.id);
      assert(expected, "Duplicate, unknown or misplaced observation in " + job);
      assert(
        [
          row.operationId,
          ...Object.values(row.scope),
          ...row.processes.map((p) => p.id),
          ...row.receiptIds,
        ].every((id) => typeof id === "string" && redacted.test(id)),
        "Unredacted reference in " + job,
      );
      const services = Object.fromEntries(
        expected.services.map((name) => [name, observed.services[name]]),
      );
      const record = {
        ...row,
        candidateDigest,
        provenance: { ...observed, services },
        status: "passed",
        source: expected.source,
        runLink,
      };
      const mismatch = compareEvidence(expected, record, candidateDigest, candidate);
      if (mismatch) throw new Error(expected.id + ": " + mismatch);
      records.push(record);
      pending.delete(row.id);
    }
  }
  assert.equal(pending.size, 0, "Missing observations for " + job);
  return { records };
}

export function combine({ candidate, plan }, runLink, submissions) {
  assert.deepEqual(Object.keys(submissions).sort(), jobs.toSorted());
  const records = [];
  for (const job of jobs) {
    const file = submissions[job];
    assert.deepEqual(Object.keys(file), ["records"]);
    const pending = recordsFor(job, plan);
    for (const record of file.records) {
      assert(pending.delete(record.id), "Duplicate or misplaced observation in " + job);
      assert.equal(record.runLink, runLink);
      records.push(record);
    }
    assert.equal(pending.size, 0, "Incomplete " + job);
  }
  const results = { records: records.sort((a, b) => a.id.localeCompare(b.id)) };
  const { failures } = compareResults(inventory, candidate, results);
  if (failures.length) throw new Error(failures.slice(0, 12).join("\n"));
  return results;
}
