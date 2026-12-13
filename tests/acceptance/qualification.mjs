import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const { version: sdkVersion } = JSON.parse(
  readFileSync(new URL("../../sdk/typescript/package.json", import.meta.url), "utf8"),
);

const environments = {
  contract: { source: "fixture", services: [] },
  "network-free": { source: "isolated", services: [] },
  stateful: { source: "live", services: ["postgres", "openfga"] },
  issuer: { source: "live", services: ["postgres", "openfga", "zitadel"] },
  siem: { source: "live", services: ["postgres", "openfga", "siem"] },
  compose: { source: "live", services: ["postgres", "openfga", "zitadel", "compose"] },
  helm: { source: "live", services: ["postgres", "openfga", "zitadel", "helm", "kubernetes"] },
  installed: { source: "installed", services: ["postgres", "openfga", "zitadel"] },
};

const lanes = {
  sdk: ["ts", "go"],
  pair: ["ts-ts", "ts-go", "go-ts", "go-go"],
};

const switches = ["sms", "spiffe"];
const profiles = new Set(
  (
    "standard browser native cli bearer agent delegated saml oidc public invite-only verified-domain scim-only " +
    "session subject client human-human human-agent agent-agent agent-human json yaml ts-builder go-builder " +
    "roles-neither roles-edit roles-custom roles-both directory-plain directory-enriched " +
    "resource-direct resource-inherited resource-creator resource-excluded"
  ).split(" "),
);
for (const feature of switches) {
  profiles.add(feature + "-enabled");
  profiles.add(feature + "-disabled");
}

const slug = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const safeId = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/;
const digest = /^sha256:[0-9a-f]{64}$/;
const commit = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const pin = /^v?\d+\.\d+(?:\.\d+)?(?:[-+][a-zA-Z0-9._-]+)?$/;

function requireValue(condition, error) {
  if (!condition) throw new Error(error);
}

function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function keysAre(value, keys) {
  return (
    record(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}

function matches(value, pattern) {
  return typeof value === "string" && pattern.test(value);
}

function distinct(values, predicate) {
  return Array.isArray(values) && new Set(values).size === values.length && values.every(predicate);
}

function phaseFor(id) {
  if (id.startsWith("I") || id === "P5") return 2;
  if (id.startsWith("A")) return 3;
  if (id.startsWith("P")) return 4;
  return id === "O3" ? 6 : 5;
}

export function validateInventory(inventory, scenarioIds) {
  requireValue(
    keysAre(inventory, ["version", "scenarios"]) &&
      matches(inventory.version, /^\d+\.\d+\.\d+$/) &&
      inventory.version === sdkVersion,
    `Expected inventory v${sdkVersion}`,
  );
  const expected = new Set(scenarioIds);
  requireValue(
    expected.size === 30 && scenarioIds.length === 30,
    "The reviewed matrix must have 30 unique scenarios",
  );
  requireValue(Array.isArray(inventory.scenarios), "Inventory scenarios must be an array");
  for (const scenario of inventory.scenarios) {
    requireValue(
      keysAre(scenario, ["id", "phase", "ownerIssue", "contract", "cases"]),
      "Invalid scenario record",
    );
    const { id } = scenario;
    requireValue(expected.delete(id), "Unknown or duplicate scenario " + id);
    requireValue(scenario.phase === phaseFor(id), "Wrong delivery phase for " + id);
    requireValue(
      Number.isInteger(scenario.ownerIssue) &&
        scenario.ownerIssue >= 78 &&
        scenario.ownerIssue <= 91,
      "Missing delivery owner for " + id,
    );
    requireValue(
      matches(scenario.contract, /^docs\/content\/review\/[a-z-]+\/[a-z-]+\.md$/),
      "Missing contract link for " + id,
    );
    requireValue(
      Array.isArray(scenario.cases) && scenario.cases.length > 0,
      "No acceptance cases for " + id,
    );
    const caseNames = new Set();
    for (const testCase of scenario.cases) {
      requireValue(
        keysAre(testCase, ["name", "topology", "environments", "profiles", "expected"]),
        "Invalid case in " + id,
      );
      const name = id + "." + testCase.name;
      requireValue(
        matches(testCase.name, slug) && !caseNames.has(name),
        "Invalid or duplicate case " + name,
      );
      caseNames.add(name);
      requireValue(Object.hasOwn(lanes, testCase.topology), "Unknown SDK topology in " + name);
      requireValue(
        distinct(testCase.environments, (environment) =>
          Object.hasOwn(environments, environment),
        ) && testCase.environments.length > 0,
        "Invalid environments in " + name,
      );
      requireValue(
        distinct(testCase.profiles, (profile) => profiles.has(profile)) &&
          testCase.profiles.length > 0,
        "Invalid profiles in " + name,
      );
      const outcome = testCase.expected;
      requireValue(
        keysAre(outcome, ["outcome", "observations"]) &&
          matches(outcome.outcome, slug) &&
          distinct(outcome.observations, (observation) => matches(observation, slug)) &&
          outcome.observations.length > 0,
        "Expected outcome and independent observations are required in " + name,
      );
    }
  }
  requireValue(expected.size === 0, "Missing scenarios " + [...expected].join(", "));
  const allProfiles = new Set(
    inventory.scenarios.flatMap((scenario) =>
      scenario.cases.flatMap((testCase) => testCase.profiles),
    ),
  );
  for (const feature of switches) {
    requireValue(
      allProfiles.has(feature + "-enabled") && allProfiles.has(feature + "-disabled"),
      "Incomplete feature coverage for " + feature,
    );
  }
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (!record(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, canonical(value[key])]),
  );
}

export function fingerprint(value) {
  return (
    "sha256:" +
    createHash("sha256")
      .update(JSON.stringify(canonical(value)))
      .digest("hex")
  );
}

function activeProfile(profile, features) {
  return switches.every((feature) => {
    if (profile === feature + "-enabled") return features[feature];
    if (profile === feature + "-disabled") return !features[feature];
    return true;
  });
}

export function expand(inventory, features) {
  const required = new Map();
  for (const scenario of inventory.scenarios) {
    for (const testCase of scenario.cases) {
      for (const environment of testCase.environments) {
        for (const profile of testCase.profiles.filter((profile) =>
          activeProfile(profile, features),
        )) {
          for (const lane of lanes[testCase.topology]) {
            const id = [scenario.id + "." + testCase.name, environment, profile, lane].join("/");
            required.set(id, {
              id,
              scenario: scenario.id,
              phase: scenario.phase,
              ownerIssue: scenario.ownerIssue,
              environment,
              profile,
              lane,
              source: environments[environment].source,
              services: environments[environment].services,
              expected: testCase.expected,
            });
          }
        }
      }
    }
  }
  return required;
}

function validateCandidate(inventory, candidate) {
  requireValue(
    keysAre(candidate, [
      "version",
      "kind",
      "runId",
      "commit",
      "inventoryDigest",
      "artifactDigests",
      "modelRevision",
      "schemaRevision",
      "services",
      "features",
    ]) && candidate.version === inventory.version,
    "Invalid candidate record or version",
  );
  requireValue(
    ["release", "synthetic"].includes(candidate.kind) && matches(candidate.runId, safeId),
    "Invalid candidate run identity",
  );
  requireValue(
    matches(candidate.commit, commit) && candidate.inventoryDigest === fingerprint(inventory),
    "Invalid commit or stale inventory digest",
  );
  requireValue(
    keysAre(candidate.artifactDigests, ["ts", "go", "cli"]) &&
      Object.values(candidate.artifactDigests).every((value) => matches(value, digest)),
    "Candidate needs exact TypeScript, Go and CLI artifact digests",
  );
  requireValue(
    matches(candidate.modelRevision, safeId) && matches(candidate.schemaRevision, safeId),
    "Candidate needs model and schema revisions",
  );
  requireValue(
    keysAre(candidate.features, switches) &&
      switches.every((feature) => typeof candidate.features[feature] === "boolean"),
    "Candidate must explicitly select SMS and SPIFFE",
  );
  const required = expand(inventory, candidate.features);
  const serviceNames = [
    ...new Set(
      [...required.values()].flatMap(({ environment }) => environments[environment].services),
    ),
  ];
  requireValue(
    keysAre(candidate.services, serviceNames) &&
      Object.values(candidate.services).every(
        (value) => matches(value, pin) || matches(value, digest),
      ),
    "Candidate must record all required service versions or image digests",
  );
  return required;
}

export function candidatePlan(inventory, candidate) {
  return [...validateCandidate(inventory, candidate).values()];
}

function validRunLink(value) {
  if (typeof value !== "string") return false;
  const url = URL.parse(value);
  return Boolean(
    url && url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash,
  );
}

export function compareEvidence(expected, result, candidateDigest, candidate) {
  if (result.status !== "passed")
    return "status must be passed (failed, skipped, flaky and inconclusive attempts block qualification)";
  if (result.candidateDigest !== candidateDigest) return "stale or mismatched candidate";
  if (result.source !== expected.source) return "wrong evidence source for " + expected.environment;
  const observed = result.provenance;
  if (
    !keysAre(observed, [
      "commit",
      "artifactDigests",
      "modelRevision",
      "schemaRevision",
      "services",
    ]) ||
    observed.commit !== candidate.commit ||
    !keysAre(observed.artifactDigests, ["ts", "go", "cli"]) ||
    Object.keys(candidate.artifactDigests).some(
      (name) => observed.artifactDigests[name] !== candidate.artifactDigests[name],
    ) ||
    observed.modelRevision !== candidate.modelRevision ||
    observed.schemaRevision !== candidate.schemaRevision ||
    !keysAre(observed.services, expected.services) ||
    expected.services.some((name) => observed.services[name] !== candidate.services[name])
  ) {
    return "observed commit, artifact, model, schema or service pin differs from the candidate";
  }
  if (
    !matches(result.operationId, safeId) ||
    !keysAre(result.scope, ["product", "environment", "workspace"]) ||
    !Object.values(result.scope).every(
      (value) => typeof value === "string" && value.startsWith("test-") && matches(value, safeId),
    ) ||
    !validRunLink(result.runLink)
  ) {
    return "missing or invalid sanitized scope, operation or run link";
  }
  const processSdks = expected.lane.split("-");
  if (
    !Array.isArray(result.processes) ||
    result.processes.length !== processSdks.length ||
    !result.processes.every(
      (process, index) =>
        keysAre(process, ["id", "sdk"]) &&
        matches(process.id, safeId) &&
        process.sdk === processSdks[index],
    ) ||
    new Set(result.processes.map((process) => process.id)).size !== processSdks.length
  ) {
    return "expected distinct processes in SDK order " + expected.lane;
  }
  if (result.outcome !== expected.expected.outcome) return "unexpected observed outcome";
  if (
    !keysAre(result.observations, expected.expected.observations) ||
    !Object.values(result.observations).every((value) => value === true)
  ) {
    return "missing, unexpected or failed independent observations";
  }
  const audited = expected.expected.observations.some((observation) =>
    /(?:^durable-(?:decision|receipt|audit|recovery)$|^per-item-audit$|^policy-audit$|^separate-audit-principals$)/.test(
      observation,
    ),
  );
  if (
    !distinct(result.receiptIds, (id) => matches(id, safeId)) ||
    (audited && result.receiptIds.length === 0)
  ) {
    return "missing or invalid redacted receipt references";
  }
  return undefined;
}

export function compareResults(inventory, candidate, results) {
  const required = validateCandidate(inventory, candidate);
  requireValue(
    keysAre(results, ["records"]) && Array.isArray(results.records),
    "Expected results with a records array",
  );
  const candidateDigest = fingerprint(candidate);
  const seen = new Set();
  const failures = [];
  for (const result of results.records) {
    if (
      !keysAre(result, [
        "id",
        "candidateDigest",
        "status",
        "source",
        "provenance",
        "operationId",
        "scope",
        "runLink",
        "processes",
        "outcome",
        "observations",
        "receiptIds",
      ]) ||
      typeof result.id !== "string"
    ) {
      failures.push("Malformed evidence record");
      continue;
    }
    if (seen.has(result.id)) {
      failures.push(result.id + ": duplicate result");
      continue;
    }
    seen.add(result.id);
    const expected = required.get(result.id);
    if (!expected) {
      failures.push("Unexpected result " + result.id);
      continue;
    }
    const failure = compareEvidence(expected, result, candidateDigest, candidate);
    if (failure) failures.push(result.id + ": " + failure);
  }
  for (const id of required.keys()) {
    if (!seen.has(id)) failures.push("Missing result " + id);
  }
  return { required: required.size, failures: failures.sort() };
}
