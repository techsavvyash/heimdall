import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parse } from "yaml";
import { candidatePlan, fingerprint } from "../acceptance/qualification.mjs";

export const json = (file) => JSON.parse(readFileSync(file, "utf8"));
export const save = (file, data) =>
  writeFileSync(file, JSON.stringify(data, null, 2) + "\n", { flag: "wx", mode: 0o600 });
export const inventory = json("contracts/requirements/v0.6.json");
export const sdk = json("sdk/typescript/package.json");
export const moduleName = "github.com/techsavvyash/heimdall/sdk/go";
export const tag = "sdk/go/v" + inventory.version;
const command = (bin, ...args) =>
  execFileSync(bin, args, { encoding: "utf8", stdio: "pipe" }).trim();
const git = (...args) => command("git", ...args);
export const sha256 = (bytes) => "sha256:" + createHash("sha256").update(bytes).digest("hex");
const hash = (file) => sha256(readFileSync(file));

export function releaseFiles(dir) {
  const names = readdirSync(dir).filter(
    (name) =>
      name.startsWith("heimdall-cli-v" + inventory.version + "-") && name.endsWith(".tar.gz"),
  );
  assert.equal(names.length, 1, "Expected one operator bundle");
  assert.match(names[0], /^heimdall-cli-v[0-9.]+-(linux|darwin)-(amd64|arm64)\.tar\.gz$/);
  return {
    ts: join(dir, "techsavvyash-heimdall-sdk-" + inventory.version + ".tgz"),
    go: join(dir, "heimdall-go-v" + inventory.version + ".zip"),
    cli: join(dir, names[0]),
  };
}
export function artifactDigests(files) {
  return Object.fromEntries(Object.entries(files).map(([k, file]) => [k, hash(file)]));
}
function tree() {
  assert(
    !git("status", "--porcelain", "--untracked-files=all"),
    "Use a clean checkout, with results outside the working tree",
  );
  const commit = git("rev-parse", "HEAD");
  if (process.env.GITHUB_SHA) assert.equal(commit, process.env.GITHUB_SHA);
  assert.equal(sdk.version, inventory.version);
  assert.equal(sdk.name, "@techsavvyash/heimdall-sdk");
  assert(!sdk.private);
  assert.equal(readFileSync("sdk/go/go.mod", "utf8").split("\n")[0], "module " + moduleName);
  assert.equal(
    readFileSync("sdk/go/internal/contract/version.go", "utf8").trim().split("\n").at(-1),
    'const SDKVersion = "' + sdk.version + '"',
  );
  assert.equal(
    readFileSync("sdk/typescript/src/internal/version.ts", "utf8").trim(),
    'export const sdkVersion = "' + sdk.version + '";',
  );
  const modelFiles = [
    "contracts/fixtures/tenant-model-v1.json",
    "contracts/fixtures/resource-model-v1.json",
    "contracts/fixtures/policy-stack.json",
  ];
  return {
    commit,
    modelRevision: "models-" + fingerprint(modelFiles.map(hash)).slice(7),
    schemaRevision: "sql-" + git("rev-parse", "HEAD:contracts/persistence"),
  };
}
export function toolVersion(name) {
  if (name === "helm")
    return command("helm", "version", "--template", "{{.Version}}").replace(/^v/, "");
  if (name === "compose")
    return command("docker", "compose", "version", "--short").replace(/^v/, "");
  throw new Error("Unknown tool");
}
export function servicePins() {
  const pins = json("deploy/verification/versions.json");
  const node = parse(readFileSync("deploy/local/cluster/kind.yaml", "utf8")).nodes[0].image;
  const [, kubernetes] = /^kindest\/node:v(\d+\.\d+\.\d+)@sha256:[a-f0-9]{64}$/.exec(node);
  return {
    postgres: pins.postgres.image.split("@")[1],
    openfga: pins.openfga.image.split("@")[1],
    zitadel: pins.zitadel.image.split("@")[1],
    siem: hash("tests/identity/operations-siem.mjs"),
    kubernetes,
  };
}
function sums(files, digests) {
  return Object.entries(files)
    .map(([k, file]) => digests[k].slice(7) + "  " + basename(file) + "\n")
    .join("");
}
export function verify(dir) {
  const candidate = json(join(dir, "candidate.json"));
  assert.equal(candidate.kind, "release");
  assert.deepEqual(candidate.features, { sms: false, spiffe: true });
  const observed = tree();
  for (const [key, value] of Object.entries(observed))
    assert.equal(candidate[key], value, "Wrong " + key);
  const files = releaseFiles(dir);
  const digests = artifactDigests(files);
  assert.deepEqual(candidate.artifactDigests, digests);
  assert.equal(readFileSync(join(dir, "SHA256SUMS"), "utf8"), sums(files, digests));
  const services = servicePins();
  for (const [key, pin] of Object.entries(services)) assert.equal(candidate.services[key], pin);
  const plan = candidatePlan(inventory, candidate);
  assert.deepEqual(json(join(dir, "plan.json")), {
    candidateDigest: fingerprint(candidate),
    required: plan,
  });
  return { candidate, files, plan, observed: { ...observed, artifactDigests: digests, services } };
}

function prepare(dir, runId) {
  assert.match(runId, /^[\w.-]{1,96}$/);
  const source = tree();
  const services = { ...servicePins(), compose: toolVersion("compose"), helm: toolVersion("helm") };
  mkdirSync(dir, { mode: 0o700 });
  execFileSync("pnpm", ["run", "build"], { stdio: "inherit" });
  execFileSync("pnpm", ["--filter", sdk.name, "pack", "--pack-destination", dir], {
    stdio: "pipe",
  });
  execFileSync("python3", ["tests/release/archive.py", dir], { stdio: "inherit" });
  const files = releaseFiles(dir);
  const candidate = {
    version: inventory.version,
    kind: "release",
    runId,
    ...source,
    inventoryDigest: fingerprint(inventory),
    artifactDigests: artifactDigests(files),
    services,
    features: { sms: false, spiffe: true },
  };
  const required = candidatePlan(inventory, candidate);
  save(join(dir, "candidate.json"), candidate);
  save(join(dir, "plan.json"), { candidateDigest: fingerprint(candidate), required });
  writeFileSync(join(dir, "SHA256SUMS"), sums(files, candidate.artifactDigests), { flag: "wx" });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [action, dir, runId, ...extra] = process.argv.slice(2);
  assert(
    dir && !extra.length && (action === "prepare" ? runId : action === "verify" && !runId),
    "Usage: candidate.mjs prepare DIRECTORY RUN_ID | verify DIRECTORY",
  );
  if (action === "prepare") prepare(resolve(dir), runId);
  const { candidate, plan } = verify(resolve(dir));
  console.log(
    JSON.stringify({
      commit: candidate.commit,
      runId: candidate.runId,
      candidateDigest: fingerprint(candidate),
      required: plan.length,
    }),
  );
}
