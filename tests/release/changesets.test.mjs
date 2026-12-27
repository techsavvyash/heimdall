import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

test("pending notes generate one paired SDK release without versioning private packages", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "heimdall-changesets-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: "1", CI: "true" };
  const run = (cmd, ...args) =>
    execFileSync(cmd, args, { cwd, env, encoding: "utf8", stdio: "pipe" });
  const changeset = (...args) => run(process.execPath, resolve("scripts/changeset.mjs"), ...args);
  const read = (file) => readFileSync(join(cwd, file), "utf8");
  const write = (file, text) => writeFileSync(join(cwd, file), text);
  const pkg = "sdk/typescript/package.json";
  const go = "sdk/go/internal/contract/version.go";
  const ts = "sdk/typescript/src/internal/version.ts";
  const inventory = "contracts/requirements/v0.6.json";
  const homepage = "packages/homepage/src/main.jsx";
  const log = "sdk/typescript/CHANGELOG.md";
  const unchanged = [
    "package.json",
    "examples/ledger/package.json",
    "packages/homepage/package.json",
    "docs/package.json",
  ];
  for (const file of [
    ".changeset",
    ".oxfmtrc.json",
    "pnpm-workspace.yaml",
    ...unchanged,
    pkg,
    ts,
    go,
    inventory,
    homepage,
    log,
  ]) {
    cpSync(file, join(cwd, file), { recursive: true });
  }
  // Reuse the installed CLI and formatter without asking pnpm to install this fixture.
  write(
    "pnpm-workspace.yaml",
    read("pnpm-workspace.yaml") + "\npmOnFail: ignore\nverifyDepsBeforeRun: false\noffline: true\n",
  );
  symlinkSync(resolve("node_modules"), join(cwd, "node_modules"), "junction");
  const before = JSON.parse(read(pkg));
  const note = ".changeset/test-release-only.md";
  write(note, `---\n"${before.name}": patch\n---\n\nTest release entry.\n`);
  run("git", "init", "--quiet", "--template=", "--initial-branch=main");
  run("git", "add", ".changeset");
  run(
    "git",
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "-qm",
    "Test notes",
  );

  changeset("status", "--output", "plan.json");
  const plan = JSON.parse(read("plan.json"));
  const bumps = plan.releases.filter((r) => r.type !== "none");
  assert.deepEqual(
    bumps.map((r) => r.name),
    [before.name],
  );
  const next = bumps[0].newVersion;
  assert.notEqual(next, before.version);

  const original = read(go);
  write(go, original.replace(before.version, "stale"));
  assert.throws(() => changeset("version"), /Expected one version/);
  assert.equal(JSON.parse(read(pkg)).version, before.version);
  assert(existsSync(join(cwd, note)));
  write(go, original);

  changeset("version");
  assert.equal(JSON.parse(read(pkg)).version, next);
  assert.equal(JSON.parse(read(inventory)).version, next);
  for (const file of [go, ts, homepage]) assert(read(file).includes(`"${next}"`), file);
  assert(read(log).includes(`## ${next}\n`));
  assert(read(log).includes("Test release entry."));
  assert(read(log).includes(`## ${before.version}\n`));
  assert(!existsSync(join(cwd, note)));
  for (const file of unchanged) assert.equal(read(file), readFileSync(file, "utf8"));
});
