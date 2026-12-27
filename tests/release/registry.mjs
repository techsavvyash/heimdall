import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { promisify } from "node:util";
import { parseAllDocuments } from "yaml";

const execute = promisify(execFile);
const integrity = (bytes) => "sha512-" + createHash("sha512").update(bytes).digest("base64");

// The npm process sees one read-only loopback registry. Mirror only the
// production closure already admitted by the workspace's 30-day lock policy.
export function dependencyPins(text) {
  const lock = parseAllDocuments(text)
    .map((d) => {
      assert.equal(d.errors.length, 0);
      return d.toJS();
    })
    .find((d) => d.importers?.["sdk/typescript"]?.dependencies);
  assert(lock, "Missing SDK lock section");
  const pins = new Map();
  const visited = new Set();
  function visit(name, revision) {
    const key = name + "@" + revision;
    if (visited.has(key)) return;
    visited.add(key);
    const snapshot = lock.snapshots[key];
    const version = revision.split("(")[0];
    const id = name + "@" + version;
    const digest = lock.packages[id]?.resolution.integrity;
    assert(
      snapshot && /^sha512-[A-Za-z0-9+/]+={0,2}$/.test(digest),
      "Missing tarball integrity for " + id,
    );
    assert(/^(?:@[\w.-]+\/)?[\w.-]+$/.test(name) && /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(version));
    pins.set(id, { name, version, digest });
    for (const [child, ref] of Object.entries({
      ...snapshot.dependencies,
      ...snapshot.optionalDependencies,
    }))
      visit(child, ref);
  }
  const sdk = lock.importers["sdk/typescript"];
  for (const [name, entry] of Object.entries(sdk.dependencies)) visit(name, entry.version);
  // The isolated host supplies the SDK's runtime peer at the locked build version.
  visit("effect", sdk.devDependencies.effect.version);
  return [...pins.values()];
}

async function mirror(tarball) {
  const pins = dependencyPins(readFileSync("pnpm-lock.yaml", "utf8"));
  const packages = new Map();
  function add(bytes, name, version, digest) {
    assert.equal(integrity(bytes), digest, "Archive failed integrity check");
    // DefinitelyTyped archives use the library name for the top directory.
    const tar = (...args) =>
      execFileSync("tar", args, {
        input: bytes,
        maxBuffer: 16 * 1024 * 1024,
        encoding: "utf8",
        stdio: "pipe",
      });
    const entries = tar("-tzf", "-")
      .split("\n")
      .filter((path) => /^[a-zA-Z0-9][\w.-]*\/package\.json$/.test(path));
    assert.equal(entries.length, 1, "Missing or ambiguous package metadata for " + name);
    const metadata = JSON.parse(tar("-xzOf", "-", entries[0]));
    assert.equal(metadata.name, name);
    assert.equal(metadata.version, version);
    const path = "/tarballs/" + packages.size + ".tgz";
    packages.set(path, { metadata, bytes, digest });
  }
  const manifest = JSON.parse(readFileSync("sdk/typescript/package.json"));
  add(tarball, manifest.name, manifest.version, integrity(tarball));
  for (let i = 0; i < pins.length; i += 5) {
    await Promise.all(
      pins.slice(i, i + 5).map(async ({ name, version, digest }) => {
        const path = name + "/-/" + name.split("/").at(-1) + "-" + version + ".tgz";
        const response = await fetch("https://registry.npmjs.org/" + path, {
          redirect: "error",
          signal: AbortSignal.timeout(60000),
        });
        assert.equal(response.status, 200, "Missing pinned package " + name);
        add(Buffer.from(await response.arrayBuffer()), name, version, digest);
      }),
    );
  }
  return { packages, manifest };
}

export async function installNpm(dir, archive) {
  const { packages, manifest } = await mirror(readFileSync(archive));
  const fetched = new Set();
  const index = new Map();
  const server = createServer((req, res) => {
    if (req.method !== "GET" || req.headers.authorization || req.headers.cookie)
      return res.writeHead(403).end();
    const tarball = packages.get(req.url);
    if (tarball) {
      fetched.add(req.url);
      return res.writeHead(200, { "content-type": "application/octet-stream" }).end(tarball.bytes);
    }
    const key = req.url.slice(1).replace(/%2f/gi, "/");
    if (!index.has(key)) return res.writeHead(404).end();
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(index.get(key)));
  });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const registry = "http://127.0.0.1:" + server.address().port;
    for (const [path, { metadata, digest }] of packages) {
      const { name, version } = metadata;
      if (!index.has(name))
        index.set(name, { name, "dist-tags": { latest: version }, versions: {} });
      index.get(name).versions[version] = {
        ...metadata,
        dist: { tarball: registry + path, integrity: digest },
      };
    }
    mkdirSync(dir, { mode: 0o700 });
    const { pg } = manifest.dependencies;
    const { effect } = manifest.devDependencies;
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({
        private: true,
        type: "module",
        dependencies: { [manifest.name]: manifest.version, effect, pg },
      }),
    );
    const env = {
      PATH: process.env.PATH,
      HOME: dir,
      NO_PROXY: "127.0.0.1",
      NPM_CONFIG_GLOBALCONFIG: join(dir, "global.npmrc"),
      NPM_CONFIG_USERCONFIG: join(dir, "user.npmrc"),
    };
    await execute(
      "npm",
      [
        "install",
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        "--fetch-retries=0",
        "--registry=" + registry,
      ],
      { cwd: dir, env, timeout: 120000 },
    );
    const lock = JSON.parse(readFileSync(join(dir, "package-lock.json"))).packages;
    const main = lock["node_modules/" + manifest.name];
    assert.equal(main.version, manifest.version);
    assert.equal(main.integrity, packages.get("/tarballs/0.tgz").digest);
    assert.equal(lock["node_modules/effect"].version, effect);
    assert(!lock["node_modules/" + manifest.name + "/node_modules/effect"]);
    for (const [key, entry] of Object.entries(lock)) {
      if (!key) continue;
      assert.equal(new URL(entry.resolved).origin, registry);
      const path = new URL(entry.resolved).pathname;
      assert(fetched.has(path));
      assert.equal(entry.integrity, packages.get(path).digest);
    }
    assert(fetched.has("/tarballs/0.tgz"), "The candidate tarball was not fetched");
    return { version: main.version, packages: fetched.size };
  } finally {
    server.close();
    server.closeAllConnections();
  }
}
