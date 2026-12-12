import assert from "node:assert/strict";
import { copyFileSync, cpSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// Exercise an installed consumer outside the module and the repository.
// The local proxy serves the exact committed SDK tree without publishing a
// tag. Transitive dependencies come from the pinned SDK module cache.
export function installHelpers(exec, tmp, here) {
  const module = "github.com/techsavvyash/heimdall/sdk/go";
  const git = (...args) => exec("git", args, { cwd: here }).toString().trim();
  const id = git("rev-parse", "HEAD").slice(0, 12);
  const time = new Date(Number(git("show", "-s", "--format=%ct", "HEAD")) * 1000).toISOString();
  const version = "v0.0.0-" + time.slice(0, 19).replace(/[^0-9]/g, "") + "-" + id;
  const proxy = join(tmp, "proxy");
  const base = join(proxy, module, "@v");
  mkdirSync(base, { recursive: true });
  const manifest = git("show", "HEAD:sdk/go/go.mod") + "\n";
  writeFileSync(join(base, version + ".mod"), manifest);
  writeFileSync(join(base, version + ".info"), JSON.stringify({ Version: version, Time: time }));
  writeFileSync(join(base, "list"), version + "\n");
  exec(
    "git",
    [
      "archive",
      "--format=zip",
      "--output=" + join(base, version + ".zip"),
      "--prefix=" + module + "@" + version + "/",
      "HEAD:sdk/go",
    ],
    { cwd: here },
  );
  const external = "module example.invalid/consumer";
  assert(manifest.startsWith("module " + module + "\n"));
  writeFileSync(
    join(tmp, "go.mod"),
    manifest.replace("module " + module, external) + "\nrequire " + module + " " + version + "\n",
  );
  copyFileSync("sdk/go/go.sum", join(tmp, "go.sum"));
  exec("go", ["mod", "download"], { cwd: join(here, "sdk/go") });
  const env = {
    ...process.env,
    GOWORK: "off",
    GOOS: "linux",
    CGO_ENABLED: "0",
    GOPROXY: pathToFileURL(proxy).href,
    GONOPROXY: "none",
    GONOSUMDB: module,
  };
  const go = (...args) => exec("go", args, { env }).toString();
  go("mod", "download", module);
  const installed = JSON.parse(go("list", "-mod=readonly", "-m", "-json", module));
  assert(installed.Version === version && !installed.Replace && installed.Sum?.startsWith("h1:"));
  mkdirSync(join(tmp, "helper"));
  copyFileSync("sdk/go/testdata/helper-consumer/main.go", join(tmp, "helper/main.go"));
  copyFileSync("sdk/typescript/test/fixtures/helper-consumer.mjs", join(tmp, "helper.mjs"));
  assert(
    go("list", "-deps", "-mod=readonly", "./helper")
      .trim()
      .split("\n")
      .includes(module + "/heimdalltest"),
  );
  go("build", "-mod=readonly", "-trimpath", "-o", join(tmp, "helper-go"), "./helper");
  return () => {
    // Use the same installation for a native pair against the real adapters.
    cpSync("sdk/go/testdata/identity-worker", join(tmp, "worker"), { recursive: true });
    const native = { ...env, GOOS: process.platform === "win32" ? "windows" : process.platform };
    const deps = exec("go", ["list", "-mod=readonly", "-deps", "./worker"], { env: native })
      .toString()
      .trim()
      .split("\n");
    assert(deps.includes(module) && !deps.includes(module + "/heimdalltest"));
    for (const target of ["worker", "helper"])
      exec(
        "go",
        ["build", "-mod=readonly", "-trimpath", "-o", join(tmp, target + "-native"), "./" + target],
        { env: native },
      );
    const src = "sdk/typescript/test/fixtures";
    for (const name of readdirSync(src).filter((n) =>
      /^(identity-worker|authority-worker|policy-[a-z-]+|operations-lifecycle)\.mjs$/.test(n),
    ))
      copyFileSync(join(src, name), join(tmp, name));
  };
}
