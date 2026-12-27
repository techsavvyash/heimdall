import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { evidence } from "../acceptance/evidence.mjs";
import { installNpm } from "../release/registry.mjs";
import { installHelpers } from "./helper-install.mjs";

const scratch = mkdtempSync(join(tmpdir(), "heimdall-offline-"));
const tmp = join(scratch, "consumer");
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
  const args = process.argv.slice(2);
  const compare = args.includes("--compare");
  const archive = args.find((a) => a !== "--compare");
  const sdk = JSON.parse(readFileSync("sdk/typescript/package.json"));
  let tarball;
  if (archive) {
    // The release path verifies the tarball and every dependency against
    // the candidate manifest and workspace lock via the isolated registry.
    tarball = join(scratch, "candidate.tgz");
    copyFileSync(archive, tarball);
    await installNpm(tmp, tarball);
  } else {
    mkdirSync(tmp, { mode: 0o700 });
    exec("pnpm", ["--filter", "@techsavvyash/heimdall-sdk", "pack", "--pack-destination", tmp], {
      cwd: here,
    });
    const file = readdirSync(tmp).find((name) => name.endsWith(".tgz"));
    assert(file);
    tarball = join(tmp, file);
    const { pg } = sdk.dependencies;
    const { effect } = sdk.devDependencies;
    writeFileSync(
      join(tmp, "package.json"),
      JSON.stringify({
        type: "module",
        dependencies: { effect, pg, "@techsavvyash/heimdall-sdk": "file:./" + file },
      }),
    );
    writeFileSync(
      join(tmp, "pnpm-workspace.yaml"),
      "minimumReleaseAge: 43200\nminimumReleaseAgeStrict: true\n",
    );
    exec("pnpm", ["install", "--prefer-offline", "--ignore-scripts"]);
  }
  const digest = createHash("sha256").update(readFileSync(tarball)).digest("hex");
  const { installNative, goArchiveSHA256, goModuleSum } = installHelpers(
    exec,
    tmp,
    here,
    process.env.HEIMDALL_GO_ARCHIVE,
    sdk.version,
  );
  writeFileSync(join(tmp, "fixture.json"), JSON.stringify(input));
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
  assert.equal(new Set(actual.map((row) => row.pid)).size, 2);
  const results = evidence();
  for (const [index, sdk] of ["ts", "go"].entries()) {
    const record = results.observer({ productId: input.manifest.productId, environment }, "O4", [
      sdk,
    ]);
    const scope = {
      workspace: input.workspace,
      operationId: (sdk === "ts" ? digest : goArchiveSHA256) + "-" + sdk,
    };
    const { pid, ...result } = actual[index];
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
    record("network-disabled-testing-sdk", {
      ...scope,
      processes: [pid],
      outcome: "parity",
      observations: ["offline", "decisions", "boundary-times", "errors"],
    });
    record("unsupported-test-helper-path", {
      ...scope,
      processes: [pid],
      outcome: "unsupported",
      observations: ["explicit-failure", "no-fallback"],
    });
  }
  const observations = results.finish(process.env.HEIMDALL_OFFLINE_EVIDENCE, 4);
  console.log(
    JSON.stringify({
      offlineHelpers: {
        observations,
        sdks: ["ts", "go"],
        network: "none",
        archiveSHA256: digest,
        goArchiveSHA256,
        goModuleSum,
        unsupported: true,
      },
    }),
  );
  if (compare) {
    installNative();
    const { compareInstalled } = await import("./helper-parity.mjs");
    await compareInstalled(tmp);
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
