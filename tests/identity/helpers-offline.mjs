import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";

const tmp = mkdtempSync(join(tmpdir(), "heimdall-offline-"));
const image =
  "node:24-bookworm-slim@sha256:01d566e8d94d8c619591d78652babfccd3c6992a3dffa9ed5ab39e11cf6c70e9";
const exec = (cmd, args, extra = {}) =>
  execFileSync(cmd, args, {
    cwd: tmp,
    timeout: 180000,
    maxBuffer: 128 * 1024 * 1024,
    stdio: "pipe",
    ...extra,
  });
const here = process.cwd();
const source = JSON.parse(readFileSync("contracts/fixtures/testing-sdk-v1.json"));
const {
  issuer,
  environment,
  policyVersion,
  identityFreshnessMs,
  clientPolicies,
  identities,
  members,
} = source;
const input = {
  manifest: source.manifest,
  workspace: "north",
  actions: ["document.read", "document.publish"],
  at: source.startAt,
  options: {
    issuer,
    environment,
    policyVersion,
    identityFreshnessMs,
    clientPolicies,
    identities,
    members,
  },
};
try {
  const archive = process.argv[2];
  if (archive) copyFileSync(archive, join(tmp, "sdk.tgz"));
  else
    exec("pnpm", ["--filter", "@techsavvyash/heimdall-sdk", "pack", "--pack-destination", tmp], {
      cwd: here,
    });
  const tarball = readdirSync(tmp).find((file) => file.endsWith(".tgz"));
  assert(tarball);
  const digest = createHash("sha256")
    .update(readFileSync(join(tmp, tarball)))
    .digest("hex");
  writeFileSync(
    join(tmp, "package.json"),
    JSON.stringify({
      type: "module",
      dependencies: { "@techsavvyash/heimdall-sdk": "file:./" + tarball },
    }),
  );
  writeFileSync(
    join(tmp, "pnpm-workspace.yaml"),
    "minimumReleaseAge: 43200\nminimumReleaseAgeStrict: true\n",
  );
  exec("pnpm", ["install", "--prefer-offline", "--ignore-scripts"]);
  copyFileSync("sdk/typescript/test/fixtures/helper-consumer.mjs", join(tmp, "helper.mjs"));
  writeFileSync(join(tmp, "fixture.json"), JSON.stringify(input));
  exec(
    "go",
    [
      "build",
      "-mod=readonly",
      "-trimpath",
      "-o",
      join(tmp, "helper-go"),
      "./testdata/helper-consumer",
    ],
    {
      cwd: "sdk/go",
      env: { ...process.env, GOOS: "linux", CGO_ENABLED: "0" },
    },
  );
  // Only the installed runtime, test binaries and a public fixture enter
  // the isolated container. No credentials or external network are available.
  const payload = exec(
    "tar",
    ["-czf", "-", "node_modules", "fixture.json", "helper.mjs", "helper-go"],
    { env: { ...process.env, COPYFILE_DISABLE: "1" } },
  );
  const out = exec(
    "docker",
    [
      "run",
      "--rm",
      "-i",
      "--network",
      "none",
      "--user",
      "1000:1000",
      "--read-only",
      "--security-opt",
      "no-new-privileges",
      "--cap-drop",
      "ALL",
      "--tmpfs",
      "/tmp:rw,exec,nosuid,size=192m",
      "--workdir",
      "/tmp",
      "--entrypoint",
      "sh",
      image,
      "-ec",
      `node -e 'if(Object.values(require("node:os").networkInterfaces()).flat().some(iface=>!iface.internal))process.exit(1)'
    tar -xzf -
    node helper.mjs <fixture.json
    ./helper-go <fixture.json`,
    ],
    { input: payload },
  );
  const actual = out
    .toString()
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(actual.length, 2);
  for (const result of actual)
    assert.deepEqual(result, {
      roles: ["reader"],
      permissions: ["document.read"],
      allowed: true,
      denied: false,
      decisions: [
        { permission: "document.read", allowed: true },
        { permission: "document.publish", allowed: false },
      ],
      require: "forbidden",
      invalid: "invalid_argument",
      missing: "unauthenticated",
      audit: "audit_unavailable",
      authorization: "unavailable",
      before: true,
      stale: "unavailable",
      expired: "unauthenticated",
      unsupported: true,
    });
  console.log(
    JSON.stringify({
      offlineHelpers: {
        sdks: ["ts", "go"],
        network: "none",
        archiveSHA256: digest,
        unsupported: true,
      },
    }),
  );
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
