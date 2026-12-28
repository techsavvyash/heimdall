import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { json, moduleName, sdk, sha256, tag, verify } from "./candidate.mjs";

const repository = "techsavvyash/heimdall";
const github = "https://api.github.com/repos/" + repository;
const registry = "https://registry.npmjs.org";
const revision = "v" + sdk.version;
const run = (program, args, options) =>
  execFileSync(program, args, {
    ...options,
    encoding: "utf8",
    timeout: 240000,
    stdio: "pipe",
    maxBuffer: 8 * 1024 * 1024,
  }).trim();
const integrity = (bytes) => "sha512-" + createHash("sha512").update(bytes).digest("base64");

async function download(url, limit, redirect = "error") {
  const response = await fetch(url, {
    redirect,
    signal: AbortSignal.timeout(90000),
    headers: { "User-Agent": "heimdall-release-verifier" },
  });
  assert.equal(response.status, 200);
  const final = new URL(response.url);
  assert.equal(final.protocol, "https:");
  assert(
    final.origin === new URL(url).origin ||
      [
        "https://release-assets.githubusercontent.com",
        "https://objects.githubusercontent.com",
        "https://github-releases.githubusercontent.com",
      ].includes(final.origin),
  );
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    assert(size <= limit, "Unexpected download size");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

const publicJSON = async (url) => JSON.parse(await download(url, 2 * 1024 * 1024));

export function requireAsset(release, name, size) {
  assert.equal(release.tag_name, tag);
  assert(
    release.draft === false && release.prerelease === false,
    "Expected a public stable release",
  );
  const assets = release.assets.filter((asset) => asset.name === name);
  assert.equal(assets.length, 1, "Expected one release asset named " + name);
  assert.equal(assets[0].state, "uploaded");
  assert.equal(assets[0].size, size);
  const url = new URL(assets[0].browser_download_url);
  assert.equal(url.origin, "https://github.com");
  assert(!url.username && !url.password && !url.search && !url.hash);
  assert.equal(
    decodeURIComponent(url.pathname),
    "/" + repository + "/releases/download/" + tag + "/" + name,
  );
  return url.href;
}

async function verifyGithub(commit, files) {
  const ref = await publicJSON(github + "/git/ref/tags/" + tag);
  assert.equal(ref.ref, "refs/tags/" + tag);
  const hash = /^[a-f0-9]{40}$/;
  assert.match(ref.object.sha, hash);
  const target =
    ref.object.type === "tag"
      ? (await publicJSON(github + "/git/tags/" + ref.object.sha)).object
      : ref.object;
  assert.equal(target.type, "commit");
  assert.equal(target.sha, commit);

  const release = await publicJSON(github + "/releases/tags/" + encodeURIComponent(tag));
  const urls = new Map();
  for (const path of files) {
    const name = basename(path);
    const bytes = readFileSync(path);
    const url = requireAsset(release, name, bytes.length);
    const published = await download(url, bytes.length, "follow");
    assert.equal(sha256(published), sha256(bytes), "Release asset digest differs for " + name);
    urls.set(path, url);
  }
  return urls;
}

export function verifyNpmLock(entry, resolved, expectedIntegrity) {
  assert.equal(entry.version, sdk.version);
  assert.equal(entry.resolved, resolved);
  assert.equal(entry.integrity, expectedIntegrity, "Unexpected installed package integrity");
  assert(!entry.link);
}

async function registryTarball(bytes) {
  const metadata = await publicJSON(
    registry + "/" + sdk.name.replace("/", "%2F") + "/" + sdk.version,
  );
  assert.equal(metadata.name, sdk.name);
  assert.equal(metadata.version, sdk.version);
  const tarball = new URL(metadata.dist.tarball);
  assert.equal(tarball.origin, registry);
  assert(!tarball.username && !tarball.password && !tarball.search && !tarball.hash);
  const expectedIntegrity = integrity(bytes);
  assert.equal(metadata.dist.integrity, expectedIntegrity);
  assert.equal(sha256(await download(tarball.href, bytes.length)), sha256(bytes));

  return tarball.href;
}

async function verifyTypescript(dir, env, archive, source, githubUrl) {
  const bytes = readFileSync(archive);
  const expectedIntegrity = integrity(bytes);
  const resolved = source === "github" ? githubUrl : await registryTarball(bytes);
  const specifier = source === "github" ? resolved : sdk.version;
  mkdirSync(dir);
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ private: true, type: "module", dependencies: { [sdk.name]: specifier } }),
  );
  const options = {
    cwd: dir,
    env: {
      ...env,
      NPM_CONFIG_CACHE: join(dir, "npm-cache"),
      NPM_CONFIG_USERCONFIG: join(dir, "user.npmrc"),
      NPM_CONFIG_GLOBALCONFIG: join(dir, "global.npmrc"),
    },
  };
  run(
    "npm",
    [
      "install",
      "--registry=" + registry,
      "--ignore-scripts",
      "--strict-peer-deps",
      "--no-audit",
      "--no-fund",
      "--fetch-retries=0",
    ],
    options,
  );
  const installed = "node_modules/" + sdk.name;
  verifyNpmLock(
    json(join(dir, "package-lock.json")).packages[installed],
    resolved,
    expectedIntegrity,
  );
  const manifest = json(join(dir, installed, "package.json"));
  assert.equal(manifest.name, sdk.name);
  assert.equal(manifest.version, sdk.version);
  run(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import assert from "node:assert/strict";
       import { createHeimdall, createPKCE } from "${sdk.name}";
       import { Heimdall, createPKCE as effectPKCE } from "${sdk.name}/effect";
       import { createTestHeimdall } from "${sdk.name}/testing";
       assert.equal(typeof createHeimdall, "function");
       assert.equal(createPKCE().codeChallengeMethod, "S256");
       assert.equal(typeof effectPKCE, "function");
       assert.equal(typeof Heimdall.layer, "function");
       assert.equal(typeof createTestHeimdall, "function");`,
    ],
    options,
  );
  return { resolved, archiveSHA256: sha256(bytes), integrity: expectedIntegrity };
}

function verifyGo(root, env, archive) {
  // Use the already selected toolchain with two fresh module caches.
  const tool = join(run("go", ["env", "GOROOT"]), "bin", "go");
  const settings = {
    ...env,
    GOTOOLCHAIN: "local",
    GOWORK: "off",
    GOENV: "off",
    GOFLAGS: "-modcacherw",
    GONOPROXY: "none",
    GOVCS: "*:off",
  };
  const local = join(root, "candidate-go");
  const proxy = join(local, moduleName, "@v");
  mkdirSync(proxy, { recursive: true });
  const entry = (file) =>
    execFileSync("unzip", ["-p", archive, moduleName + "@" + revision + "/" + file], {
      encoding: "utf8",
      timeout: 30000,
      stdio: "pipe",
    });
  const manifest = entry("go.mod");
  assert(manifest.startsWith("module " + moduleName + "\n") && !/^\s*replace\b/m.test(manifest));
  writeFileSync(join(proxy, revision + ".mod"), manifest);
  writeFileSync(
    join(proxy, revision + ".info"),
    JSON.stringify({ Version: revision, Time: run("git", ["show", "-s", "--format=%cI", "HEAD"]) }),
  );
  copyFileSync(archive, join(proxy, revision + ".zip"));
  const candidate = JSON.parse(
    run(tool, ["mod", "download", "-json", moduleName + "@" + revision], {
      cwd: root,
      env: {
        ...settings,
        GOPROXY: pathToFileURL(local).href,
        GOMODCACHE: join(root, "candidate-cache"),
        GOSUMDB: "off",
      },
    }),
  );
  assert.equal(candidate.Path, moduleName);
  assert.equal(candidate.Version, revision);
  assert.match(candidate.Sum, /^h1:[A-Za-z0-9+/]{43}=$/);
  assert.match(candidate.GoModSum, /^h1:[A-Za-z0-9+/]{43}=$/);

  const dir = join(root, "public-go");
  mkdirSync(dir);
  writeFileSync(
    join(dir, "go.mod"),
    manifest.replace("module " + moduleName, "module example.invalid/heimdall-consumer") +
      "\nrequire " +
      moduleName +
      " " +
      revision +
      "\n",
  );
  writeFileSync(join(dir, "go.sum"), entry("go.sum"));
  const go = (...args) =>
    run(tool, args, {
      cwd: dir,
      env: {
        ...settings,
        GOPROXY: "https://proxy.golang.org",
        GOSUMDB: "sum.golang.org",
        GOMODCACHE: join(root, "public-cache"),
      },
    });
  const installed = JSON.parse(go("mod", "download", "-json", moduleName));
  assert.equal(installed.Path, moduleName);
  assert.equal(installed.Version, revision);
  assert.equal(installed.Sum, candidate.Sum);
  assert.equal(installed.GoModSum, candidate.GoModSum);
  const selected = JSON.parse(go("list", "-mod=readonly", "-m", "-json", moduleName));
  assert(!selected.Replace);
  assert.equal(selected.Version, revision);
  assert.equal(selected.Sum, installed.Sum);
  writeFileSync(
    join(dir, "main.go"),
    `package main

import (
    "context"
    "errors"
    "runtime/debug"

    heimdall "${moduleName}"
    "${moduleName}/postgres"
    "${moduleName}/heimdalltest"
)

func main() {
    _, err := heimdall.New(context.Background(), []byte("{}"), []byte("{}"), heimdall.Options{})
    if !errors.Is(err, heimdall.ErrInvalidArgument) {
        panic("unexpected SDK startup result")
    }
    pair, err := heimdall.NewPKCE()
    if err != nil || pair.CodeChallengeMethod != "S256" {
        panic("unexpected PKCE result")
    }
    _ = (*heimdall.Client).OAuth
    _ = (*heimdall.OAuthResource).Authenticate
    _ = (*heimdall.Client).Authenticate
    _ = (*heimdall.Client).SignIn
    _ = (*heimdall.Executions).Bind
    _ = (*heimdall.Tenant).CheckPermissions
    _ = postgres.NewManagedStorage
    _ = heimdalltest.New
    info, ok := debug.ReadBuildInfo()
    if ok {
        for _, dep := range info.Deps {
            if dep.Path == "${moduleName}" && dep.Version == "${revision}" &&
                dep.Sum == "${candidate.Sum}" && dep.Replace == nil {
                return
            }
        }
    }
    panic("unexpected SDK dependency")
}
`,
  );
  go("run", "-mod=readonly", ".");
  return { version: revision, sum: installed.Sum, goModSum: installed.GoModSum };
}

export function packageSource(flags) {
  if (!flags.length) return "npm";
  if (flags.length === 1 && flags[0] === "--github-only") return "github";
  return undefined;
}

if (import.meta.main) {
  const [arg, ...extra] = process.argv.slice(2);
  const source = packageSource(extra);
  if (!arg || arg.startsWith("--") || !source) {
    console.error("Usage: node tests/release/public.mjs CANDIDATE_DIRECTORY [--github-only]");
    process.exitCode = 1;
  } else {
    const root = mkdtempSync(join(tmpdir(), "heimdall-public-release-"));
    let stage = "candidate verification";
    try {
      const dir = resolve(arg);
      const { candidate, files } = verify(dir);
      const env = { PATH: process.env.PATH, HOME: join(root, "home") };
      mkdirSync(env.HOME, { mode: 0o700 });
      stage = "GitHub release assets and tag";
      const urls = await verifyGithub(candidate.commit, [
        ...Object.values(files),
        join(dir, "SHA256SUMS"),
      ]);
      stage = source === "github" ? "public GitHub TypeScript tarball" : "public npm package";
      const installed = await verifyTypescript(
        join(root, "npm"),
        env,
        files.ts,
        source,
        urls.get(files.ts),
      );
      stage = "public Go module";
      const go = verifyGo(root, env, files.go);
      console.log(
        JSON.stringify({
          commit: candidate.commit,
          tag,
          artifacts: candidate.artifactDigests,
          [source === "github" ? "githubTarball" : "npm"]: installed,
          go,
        }),
      );
    } catch {
      // Never print child output, external URLs, headers or response bodies.
      console.error("Public release verification failed during " + stage);
      process.exitCode = 1;
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}
