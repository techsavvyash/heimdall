import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, cpSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { moduleName, sdk, sha256 } from "./candidate.mjs";
import { installNpm } from "./registry.mjs";

const run = (bin, args, options = {}) =>
  execFileSync(bin, args, {
    timeout: 240000,
    stdio: "pipe",
    maxBuffer: 64 * 1024 * 1024,
    ...options,
  });
const text = (bin, args, options) => run(bin, args, options).toString().trim();
const git = (...args) => text("git", args);
export const previous = {
  tag: "sdk/go/v0.5.0",
  commit: "36dba669272e89ffd5567bc8ae6644606140c6ad",
  name: "techsavvyash-heimdall-sdk-0.5.0.tgz",
  digest: "sha256:c29204c8fcdf3b938f7e11a406aaa3bd04dbe4ef19a543b580ad7f3d704ea6e7",
};

// Run the released TS archive and tagged Go binary, not a compatibility
// switch in the candidate. Fetch the archive before starting the lab.
export function installPrevious(dir, archive) {
  assert.equal(git("rev-parse", previous.tag + "^{}"), previous.commit);
  assert.equal(sha256(readFileSync(archive)), previous.digest);
  mkdirSync(dir, { mode: 0o700 });
  const ts = join(dir, "reader.mjs");
  const go = join(dir, "reader");
  const migrate = join(dir, "migrate");
  copyFileSync("tests/release/legacy/reader.mjs", ts);
  copyFileSync(archive, join(dir, previous.name));
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({
      private: true,
      type: "module",
      dependencies: { [sdk.name]: "file:./" + previous.name, pg: sdk.dependencies.pg },
    }),
  );
  writeFileSync(
    join(dir, "pnpm-workspace.yaml"),
    "minimumReleaseAge: 43200\nminimumReleaseAgeStrict: true\n",
  );
  run("pnpm", ["install", "--ignore-scripts", "--prefer-offline"], { cwd: dir });
  run("tar", ["-xf", "-", "-C", dir], {
    input: run("git", ["archive", previous.commit, "sdk/go"]),
  });
  const cwd = join(dir, "sdk/go");
  const build = (out, src) =>
    run("go", ["build", "-mod=readonly", "-trimpath", "-o", out, src], {
      cwd,
      env: { ...process.env, GOWORK: "off" },
    });
  build(go, resolve("tests/release/legacy/main.go"));
  build(migrate, "./cmd/heimdall-migrate");
  return { go, ts, migrate };
}

// Compile the actual request examples delivered to adopters in the two
// clean consumer projects. A stale public name must break qualification.
const guides = ["operations/upgrade", "identity/devices", "identity/oauth"];
function guide(language, slug) {
  const source = readFileSync("docs/content/guides/" + slug + ".md", "utf8");
  const blocks = [...source.matchAll(/^```(go|typescript)\n([\s\S]*?)\n```$/gm)].filter(
    (match) => match[1] === language,
  );
  assert.equal(blocks.length, 1, "Expected one " + language + " example in " + slug);
  return blocks[0][2];
}

// Supply the proposed tag through an empty file proxy. The only fallback is
// the local cache of pinned transitive dependencies, never another SDK copy.
function installModule(dir, zip) {
  const revision = "v" + sdk.version;
  const proxy = join(dir, "proxy");
  const base = join(proxy, moduleName, "@v");
  const root = moduleName + "@" + revision + "/";
  mkdirSync(base, { recursive: true });
  const read = (name) => run("unzip", ["-p", zip, root + name]);
  const manifest = read("go.mod").toString();
  assert(manifest.startsWith("module " + moduleName + "\n") && !/^replace\b/m.test(manifest));
  writeFileSync(join(base, revision + ".mod"), manifest);
  writeFileSync(
    join(base, revision + ".info"),
    JSON.stringify({ Version: revision, Time: git("show", "-s", "--format=%cI", "HEAD") }),
  );
  writeFileSync(join(base, "list"), revision + "\n");
  copyFileSync(zip, join(base, revision + ".zip"));
  writeFileSync(
    join(dir, "go.mod"),
    manifest.replace("module " + moduleName, "module example.invalid/release") +
      "\nrequire " +
      moduleName +
      " " +
      revision +
      "\n",
  );
  writeFileSync(join(dir, "go.sum"), read("go.sum"));
  run("go", ["mod", "download"], { cwd: "sdk/go" });
  const cache = join(text("go", ["env", "GOMODCACHE"]), "cache", "download");
  const tool = join(text("go", ["env", "GOROOT"]), "bin/go");
  const env = {
    ...process.env,
    GOTOOLCHAIN: "local",
    GOWORK: "off",
    GOPROXY: [proxy, cache].map((p) => pathToFileURL(p).href).join(","),
    GONOSUMDB: moduleName,
    GONOPROXY: "none",
    GOMODCACHE: join(dir, "downloads"),
    GOFLAGS: "-modcacherw",
  };
  const command = (...args) => text(tool, args, { env, cwd: dir });
  const installed = JSON.parse(command("mod", "download", "-json", moduleName));
  assert.equal(installed.Path, moduleName);
  assert.equal(installed.Version, revision);
  assert.equal(sha256(readFileSync(installed.Zip)), sha256(readFileSync(zip)));
  const actual = JSON.parse(command("list", "-mod=readonly", "-m", "-json", moduleName));
  assert(
    !actual.Replace &&
      actual.Version === revision &&
      actual.Sum === installed.Sum &&
      actual.Sum.startsWith("h1:"),
  );
  cpSync(join(installed.Dir, "testdata/identity-worker"), join(dir, "worker"), { recursive: true });
  const deps = command("list", "-mod=readonly", "-deps", "./worker").split("\n");
  assert(
    deps.includes(moduleName) &&
      deps.includes(moduleName + "/postgres") &&
      !deps.includes(moduleName + "/heimdalltest"),
  );
  const binary = join(dir, "installed");
  command("build", "-mod=readonly", "-trimpath", "-o", binary, "./worker");
  assert(
    command("version", "-m", binary).includes(
      "dep\t" + moduleName + "\t" + revision + "\t" + actual.Sum,
    ),
  );
  for (const slug of guides)
    writeFileSync(
      join(dir, slug.replace("/", "_") + ".go"),
      "package guide\n" + guide("go", slug) + "\n",
    );
  command("build", "-mod=readonly", ".");
  command("mod", "verify");
  return { go: binary, goSum: actual.Sum };
}

export async function installCurrent(dir, files) {
  mkdirSync(dir, { mode: 0o700 });
  const tsDir = join(dir, "ts");
  const npm = await installNpm(tsDir, files.ts);
  const examples = guides.map((slug) => {
    const name = slug.replace("/", "_") + ".mts";
    writeFileSync(join(tsDir, name), guide("typescript", slug));
    return name;
  });
  run(
    resolve("node_modules/.bin/tsc"),
    [
      "--strict",
      "--exactOptionalPropertyTypes",
      "--noEmit",
      "--skipLibCheck",
      "--verbatimModuleSyntax",
      "--module",
      "NodeNext",
      "--target",
      "ES2023",
      ...examples,
    ],
    { cwd: tsDir },
  );
  const source = "sdk/typescript/test/fixtures";
  for (const file of readdirSync(source).filter((x) =>
    /^(identity-worker|authority-worker|policy-[a-z-]+|operations-lifecycle)\.mjs$/.test(x),
  ))
    copyFileSync(join(source, file), join(tsDir, file));
  const ts = join(tsDir, "identity-worker.mjs");
  const { go, goSum } = installModule(join(dir, "go"), files.go);
  run("tar", ["-xzf", files.cli, "-C", dir]);
  const migrate = join(dir, "bin/heimdall-migrate");
  const setup = join(tsDir, "node_modules/.bin/heimdall-setup");
  for (const tool of [setup, migrate, join(dir, "bin/heimdall-keys")]) {
    assert.equal(text(tool, ["--version"]), sdk.version);
    assert.throws(
      () => run(tool, ["--version", "--status"]),
      (error) => error.status === 1 || error.status === 2,
    );
  }
  return { ts, go, migrate, setup, npm, goSum };
}
