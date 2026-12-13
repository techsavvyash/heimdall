import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { json, save, toolVersion, verify } from "./candidate.mjs";
import { checkMetrics } from "./metrics.mjs";
import { attempt, bind, combine, jobs } from "./provenance.mjs";

const [action, dir, output, input, ...extra] = process.argv.slice(2);
assert(
  dir &&
    output &&
    !extra.length &&
    (action === "combine" ? input : jobs.includes(action) || action === "performance"),
  "Use JOB CANDIDATE OUTPUT [V05_TARBALL] or combine CANDIDATE OUTPUT REPORT_DIRECTORY",
);
assert.equal(!!input, ["combine", "upgrade"].includes(action));
const root = resolve(dir);
const before = verify(root);
const runLink = attempt(before.candidate, process.env);
const { files } = before;

if (action === "combine") {
  assert.deepEqual(readdirSync(input).sort(), jobs.map((job) => job + ".json").sort());
  const submissions = Object.fromEntries(
    jobs.map((job) => [job, json(join(input, job + ".json"))]),
  );
  const report = json(join(root, "performance.json"));
  assert.deepEqual(report, checkMetrics(report, before.candidate));
  const results = combine(before, runLink, submissions);
  save(output, results);
  console.log("Combined", results.records.length, "observations for", before.candidate.runId);
} else {
  const temp = mkdtempSync(join(tmpdir(), "heimdall-observed-"));
  const paths = [];
  function execute(bin, args, variables = {}) {
    execFileSync(bin, args, {
      timeout: 50 * 60000,
      stdio: "inherit",
      env: { ...process.env, ...variables },
    });
  }
  function report(name) {
    const path = join(temp, name + ".json");
    paths.push(path);
    return { ["HEIMDALL_" + name + "_EVIDENCE"]: path };
  }
  function probe(script, name) {
    execute("node", ["tests/" + script + ".mjs"], report(name));
  }
  function checkArtifacts() {
    execute("python3", ["tests/release/archive.py", "--compare", files.ts, files.go, files.cli]);
  }
  try {
    checkArtifacts();
    let measured;
    const tools = {};
    switch (action) {
      case "performance":
        measured = JSON.parse(
          execFileSync("node", ["tests/identity/performance.mjs"], {
            timeout: 50 * 60000,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "inherit"],
          }),
        );
        break;
      case "identity":
        probe("sessions/probe", "SESSIONS");
        probe("identity/probe", "HUMAN");
        break;
      case "browser":
        probe("identity/browser/probe", "BROWSER");
        break;
      case "enterprise":
        execute("bash", ["tests/release/enterprise.sh"], report("ENTERPRISE"));
        break;
      case "authority":
      case "policy":
        probe("identity/" + action + "-contract", action.toUpperCase() + "_CONTRACT");
        probe("identity/" + action, action.toUpperCase());
        break;
      case "operations":
        probe("identity/operations", "OPERATIONS");
        break;
      case "helpers":
        execute("node", ["tests/identity/helpers-offline.mjs", "--compare", files.ts], {
          ...report("OFFLINE"),
          ...report("PARITY"),
          HEIMDALL_GO_ARCHIVE: files.go,
        });
        break;
      case "upgrade":
        execute("node", ["tests/release/consumer.mjs", root, resolve(input)], report("UPGRADE"));
        break;
      case "compose":
      case "helm": {
        tools[action] = toolVersion(action);
        assert.equal(tools[action], before.candidate.services[action]);
        const cluster = join(temp, "server-version");
        execute("bash", ["tests/adoption/stack.sh", action], {
          ...report("ADOPTION"),
          HEIMDALL_KUBERNETES_EVIDENCE: cluster,
        });
        assert.equal(toolVersion(action), tools[action]);
        if (action === "helm")
          tools.kubernetes = readFileSync(cluster, "utf8").trim().replace(/^v/, "");
        break;
      }
      default:
        throw new Error("No proof runner");
    }
    checkArtifacts();
    const after = verify(root);
    assert.deepEqual(before, after, "Candidate changed during execution");
    if (action === "performance") {
      const report = checkMetrics(measured, after.candidate);
      save(output, report);
      console.log(
        report.performanceBaseline.results.length,
        "measurements for",
        after.candidate.runId,
      );
    } else {
      Object.assign(after.observed.services, tools);
      const results = bind(action, after, runLink, paths.map(json));
      save(output, results);
      console.log(action, results.records.length, "observations for", after.candidate.runId);
    }
  } finally {
    rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
  }
}
