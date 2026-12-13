import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFileSync, cpSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";

const module = "github.com/techsavvyash/heimdall/sdk/go";
const digest = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
const escaped = (name) => name.replace(/[A-Z]/g, (letter) => "!" + letter.toLowerCase());

// Fill the proxy only with dependencies pinned in the SDK archive. The
// consumer cannot fall back to a cached or publicly served copy of the SDK.
function mirrorDependencies(exec, go, dir, proxy, manifest, checksums) {
  mkdirSync(dir);
  writeFileSync(join(dir, "go.mod"), manifest);
  writeFileSync(join(dir, "go.sum"), checksums);
  const hashes = new Map(
    checksums
      .trim()
      .split("\n")
      .map((line) => {
        const [path, version, sum] = line.split(" ");
        return [path + " " + version, sum];
      }),
  );
  const downloads = exec(go, ["mod", "download", "-json"], {
    cwd: dir,
    env: { ...process.env, GOWORK: "off", GOFLAGS: "", GOTOOLCHAIN: "local" },
  }).toString();
  for (const entry of downloads
    .trim()
    .split(/\n(?=\{)/)
    .map((line) => JSON.parse(line))) {
    assert.notEqual(entry.Path, module);
    const key = entry.Path + " " + entry.Version;
    assert(entry.Sum && entry.GoModSum, "Missing module pin for " + key);
    assert.equal(entry.Sum, hashes.get(key), "Archive module checksum differs for " + key);
    assert.equal(
      entry.GoModSum,
      hashes.get(key + "/go.mod"),
      "Archive go.mod checksum differs for " + key,
    );
    const target = join(proxy, escaped(entry.Path), "@v", escaped(entry.Version));
    mkdirSync(join(proxy, escaped(entry.Path), "@v"), { recursive: true });
    for (const [file, extension] of [
      [entry.Info, ".info"],
      [entry.GoMod, ".mod"],
      [entry.Zip, ".zip"],
    ])
      copyFileSync(file, target + extension);
  }
  return hashes;
}

export function installHelpers(exec, tmp, here, archive, sdkVersion) {
  if (archive) assert(isAbsolute(archive), "HEIMDALL_GO_ARCHIVE must be an absolute path");
  const git = (...args) => exec("git", args, { cwd: here }).toString().trim();
  const id = git("rev-parse", "HEAD").slice(0, 12);
  const time = new Date(Number(git("show", "-s", "--format=%ct", "HEAD")) * 1000).toISOString();
  const version = archive
    ? "v" + sdkVersion
    : "v0.0.0-" + time.slice(0, 19).replace(/[^0-9]/g, "") + "-" + id;
  const proxy = join(tmp, "proxy");
  const base = join(proxy, module, "@v");
  mkdirSync(base, { recursive: true });
  const zip = join(base, version + ".zip");
  if (archive) {
    copyFileSync(archive, zip);
  } else {
    exec(
      "git",
      [
        "archive",
        "--format=zip",
        "--output=" + zip,
        "--prefix=" + module + "@" + version + "/",
        "HEAD:sdk/go",
      ],
      { cwd: here },
    );
  }
  const archiveSHA256 = digest(zip);
  const read = (file) => exec("unzip", ["-p", zip, module + "@" + version + "/" + file]).toString();
  const manifest = archive ? read("go.mod") : git("show", "HEAD:sdk/go/go.mod") + "\n";
  const checksums = archive ? read("go.sum") : git("show", "HEAD:sdk/go/go.sum") + "\n";
  assert(manifest.startsWith("module " + module + "\n") && !/^\s*replace\b/m.test(manifest));
  writeFileSync(join(base, version + ".mod"), manifest);
  writeFileSync(join(base, version + ".info"), JSON.stringify({ Version: version, Time: time }));
  writeFileSync(join(base, "list"), version + "\n");
  const external = "module example.invalid/consumer";
  writeFileSync(
    join(tmp, "go.mod"),
    manifest.replace("module " + module, external) + "\nrequire " + module + " " + version + "\n",
  );
  writeFileSync(join(tmp, "go.sum"), checksums);
  // Resolve the selected toolchain before isolating the module cache.
  const toolchain = exec("go", ["env", "GOROOT"], { cwd: join(here, "sdk/go") })
    .toString()
    .trim();
  const binary = join(toolchain, "bin", "go");
  const hashes = mirrorDependencies(
    exec,
    binary,
    join(tmp, "dependencies"),
    proxy,
    manifest,
    checksums,
  );
  const env = {
    ...process.env,
    GOWORK: "off",
    GOENV: "off",
    GOFLAGS: "-modcacherw",
    GOTOOLCHAIN: "local",
    GOOS: "linux",
    CGO_ENABLED: "0",
    GOMODCACHE: join(tmp, "downloads"),
    GOPROXY: pathToFileURL(proxy).href,
    GONOPROXY: "none",
    GONOSUMDB: module,
  };
  const go = (...args) => exec(binary, args, { env }).toString();
  const downloaded = JSON.parse(go("mod", "download", "-json", module));
  assert.equal(downloaded.Path, module);
  assert.equal(downloaded.Version, version);
  assert.equal(digest(downloaded.Zip), archiveSHA256);
  const installed = JSON.parse(go("list", "-mod=readonly", "-m", "-json", module));
  assert(
    installed.Version === version &&
      !installed.Replace &&
      installed.Sum === downloaded.Sum &&
      installed.Sum?.startsWith("h1:"),
  );
  hashes.set(module + " " + version, installed.Sum);
  const sources = archive ? join(downloaded.Dir, "testdata") : join(here, "sdk/go/testdata");
  function build(target, file, environment) {
    exec(binary, ["build", "-mod=readonly", "-trimpath", "-o", join(tmp, file), "./" + target], {
      env: environment,
    });
    const buildInfo = go("version", "-m", join(tmp, file));
    assert(buildInfo.includes("dep\t" + module + "\t" + version + "\t" + installed.Sum));
    for (const line of buildInfo.split("\n")) {
      const [kind, path, revision, checksum] = line.trimStart().split("\t");
      if (kind !== "dep") continue;
      const key = path + " " + revision;
      assert(checksum && checksum === hashes.get(key), "Unpinned binary dependency " + key);
    }
  }
  mkdirSync(join(tmp, "helper"));
  copyFileSync(join(sources, "helper-consumer/main.go"), join(tmp, "helper/main.go"));
  copyFileSync("sdk/typescript/test/fixtures/helper-consumer.mjs", join(tmp, "helper.mjs"));
  assert(
    go("list", "-deps", "-mod=readonly", "./helper")
      .trim()
      .split("\n")
      .includes(module + "/heimdalltest"),
  );
  build("helper", "helper-go", env);
  function installNative() {
    // Use the same installation for a native pair against the real adapters.
    cpSync(join(sources, "identity-worker"), join(tmp, "worker"), { recursive: true });
    const native = { ...env, GOOS: process.platform === "win32" ? "windows" : process.platform };
    const deps = exec(binary, ["list", "-mod=readonly", "-deps", "./worker"], { env: native })
      .toString()
      .trim()
      .split("\n");
    assert(deps.includes(module) && !deps.includes(module + "/heimdalltest"));
    for (const target of ["worker", "helper"]) build(target, target + "-native", native);
    const src = "sdk/typescript/test/fixtures";
    for (const name of readdirSync(src).filter((n) =>
      /^(identity-worker|authority-worker|policy-[a-z-]+|operations-lifecycle)\.mjs$/.test(n),
    ))
      copyFileSync(join(src, name), join(tmp, name));
  }
  return { installNative, goArchiveSHA256: archiveSHA256, goModuleSum: installed.Sum };
}
