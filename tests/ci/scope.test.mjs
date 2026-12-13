import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const script = fileURLToPath(new URL("../../scripts/ci-scope.mjs", import.meta.url));

test("only an entirely site-related diff can skip runtime checks", (t) => {
  const temp = mkdtempSync(join(tmpdir(), "heimdall-ci-test-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const cwd = join(temp, "repo");
  mkdirSync(cwd);
  // Never inherit the outer commit hook's Git index or configuration.
  const env = { PATH: process.env.PATH, HOME: temp, GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...args) => execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
  git("init", "--quiet", "--template=", "--initial-branch=main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  function commit(...paths) {
    for (const path of paths) {
      const file = join(cwd, path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, path);
    }
    git("add", "--all");
    git("commit", "-qm", "fixture");
    return git("rev-parse", "HEAD");
  }
  function scope(base, event = "pull_request") {
    const output = join(temp, "output");
    writeFileSync(output, "");
    execFileSync(process.execPath, [script], {
      cwd,
      env: { ...env, BASE_SHA: base, GITHUB_EVENT_NAME: event, GITHUB_OUTPUT: output },
    });
    return readFileSync(output, "utf8").trim();
  }

  const full = "full=true\nsdk_guide=false";
  const site = "full=false\nsdk_guide=false";
  const initial = commit("sdk/go/old.go");
  const docs = commit(
    ".changeset/setup.md",
    "sdk/typescript/CHANGELOG.md",
    "docs/content/guides/demo.md",
    "docs/quartz.config.yaml",
    "docs/quartz/styles/custom.scss",
  );
  assert.equal(scope(initial), site);
  assert.equal(scope(docs), full);
  assert.equal(scope(initial, "workflow_dispatch"), full);
  assert.equal(scope(initial, "merge_group"), full);
  assert.equal(scope("0".repeat(40), "push"), full);
  assert.equal(scope(""), full);

  const home = commit(
    "packages/homepage/src/main.jsx",
    "scripts/check-homepage-install.mjs",
    "scripts/check-docs-navigation.mjs",
    "README.md",
  );
  assert.equal(scope(docs), site);
  assert.equal(scope(initial, "push"), site);
  commit("docs/content/guides/sdk/effect.md");
  assert.equal(scope(home), "full=false\nsdk_guide=true");

  const large = commit("docs/content/another.md");
  commit(
    ...Array.from({ length: 301 }, (_, i) => "docs/content/" + i + ".md"),
    "sdk/typescript/src/index.ts",
  );
  assert.equal(scope(large), full);
  const rename = commit("docs/content/latest.md");
  renameSync(join(cwd, "sdk/go/old.go"), join(cwd, "docs/content/old.go"));
  let base = commit("docs/content/guide.md");
  assert.equal(scope(rename), full);

  for (const path of [
    "deploy/helm/heimdall/Chart.yaml",
    ".github/workflows/checks.yml",
    ".changeset/config.json",
    "pnpm-lock.yaml",
    "contracts/README.md",
    "unknown",
  ]) {
    const head = commit(path);
    assert.equal(scope(base), full, path);
    base = head;
  }
});

test("the workspace always runs and every integration job requires a full diff", () => {
  const workflow = parse(readFileSync(".github/workflows/checks.yml", "utf8"));
  assert.deepEqual(workflow.on.push.branches, ["main"]);
  assert(Object.hasOwn(workflow.on, "pull_request"));
  const { changes, workspace, ...integration } = workflow.jobs;
  assert.equal(changes.outputs.full, "${{ steps.scope.outputs.full }}");
  assert.equal(workspace.needs, "changes");
  assert.equal(workspace.if, undefined);
  assert.deepEqual(integration["developer-stack"].strategy.matrix.stack, ["compose", "helm"]);
  for (const [name, job] of Object.entries(integration)) {
    assert.equal(job.needs, "changes", name);
    assert.equal(job.if, "needs.changes.outputs.full != 'false'", name);
  }
});
