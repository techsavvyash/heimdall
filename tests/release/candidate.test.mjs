import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { artifactDigests, inventory, releaseFiles, sdk, servicePins, tag } from "./candidate.mjs";
import { dependencyPins } from "./registry.mjs";

test("the paired SDK version selects the exact archives and refuses ambiguous operator bundles", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "heimdall-release-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(sdk.version, inventory.version);
  assert.equal(tag, "sdk/go/v" + sdk.version);
  const cli = (arch) => join(dir, "heimdall-cli-v" + sdk.version + "-linux-" + arch + ".tar.gz");
  assert.throws(() => releaseFiles(dir), /one operator bundle/);
  writeFileSync(cli("amd64"), "operator");
  const files = releaseFiles(dir);
  assert.equal(files.cli, cli("amd64"));
  assert.throws(() => artifactDigests(files), { code: "ENOENT" });
  writeFileSync(files.ts, "typescript");
  writeFileSync(files.go, "go");
  const initial = artifactDigests(files);
  for (const k of Object.keys(files)) {
    writeFileSync(files[k], "altered");
    assert.notEqual(artifactDigests(files)[k], initial[k]);
  }
  writeFileSync(cli("arm64"), "operator");
  assert.throws(() => releaseFiles(dir), /one operator bundle/);
});

test("the proof records actual service and SIEM digests", () => {
  const { kubernetes, ...services } = servicePins();
  assert.match(kubernetes, /^\d+\.\d+\.\d+$/);
  assert.deepEqual(Object.keys(services).sort(), ["openfga", "postgres", "siem", "zitadel"]);
  for (const pin of Object.values(services)) assert.match(pin, /^sha256:[a-f0-9]{64}$/);
});

test("the isolated registry rejects unpinned transitive dependencies", () => {
  const lock = readFileSync("pnpm-lock.yaml", "utf8");
  const pins = dependencyPins(lock);
  const runtime = { ...sdk.dependencies, effect: sdk.devDependencies.effect };
  for (const [name, version] of Object.entries(runtime)) {
    assert(pins.some((p) => p.name === name && p.version === version));
  }
  const indirect = pins.find((p) => !runtime[p.name]);
  assert(indirect);
  assert.throws(
    () => dependencyPins(lock.replaceAll(indirect.digest, "sha512-?")),
    /Missing tarball integrity/,
  );
});
