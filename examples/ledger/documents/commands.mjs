import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, mkdtemp, open, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, parseEnv } from "node:util";
import { Pool } from "pg";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const secretsDir = join(root, "deploy/local/secrets");
const issuer = "http://127.0.0.1:8088";
const openfgaUrl = "http://127.0.0.1:8089";
const usage = "Run node examples/ledger/documents/launcher.mjs <seed|ts|go>.";
const keyName = ".env.documents-runtime-key.json";
const signals = ["SIGINT", "SIGTERM"];
const maxPrivateBytes = 65_536;

export class DemoError extends Error {}

function privateMode(stat, expected) {
  return (stat.mode & 0o777) === expected && stat.uid === process.getuid();
}

async function privateDirectory(path, create) {
  if (create) await mkdir(path, { recursive: true, mode: 0o700 });
  const stat = await lstat(path).catch((error) => {
    if (error.code === "ENOENT")
      throw new DemoError("Run pnpm run demo:seed before starting Documents.");
    throw error;
  });
  if (!stat.isDirectory() || !privateMode(stat, 0o700))
    throw new DemoError("Documents state needs a private directory owned by the current user");
}

async function privateText(path, optional = false) {
  let file;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (error.code === "ENOENT" && optional) return undefined;
    if (error.code === "ENOENT")
      throw new DemoError(
        "Required Documents state is missing. Initialize the stack or run demo:seed.",
      );
    throw new DemoError("Cannot safely open a Documents settings file");
  }
  try {
    const stat = await file.stat();
    if (!stat.isFile() || !privateMode(stat, 0o600) || stat.size > maxPrivateBytes)
      throw new DemoError("Documents settings need mode 0600 and current-user ownership");
    return await file.readFile("utf8");
  } finally {
    await file.close();
  }
}

async function privateJSON(path) {
  const raw = await privateText(path, true);
  if (raw === undefined) return undefined;
  try {
    const value = JSON.parse(raw);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
    return value;
  } catch {
    throw new DemoError("A private Documents state file contains invalid JSON");
  }
}

async function publishOnce(directory, basename, value) {
  const path = join(directory, basename);
  const temporary = join(directory, `.${basename}.${randomUUID()}.tmp`);
  const file = await open(temporary, "wx", 0o600);
  try {
    try {
      await file.writeFile(JSON.stringify(value) + "\n", "utf8");
      await file.sync();
    } finally {
      await file.close();
    }
    try {
      await link(temporary, path);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
  } finally {
    await rm(temporary, { force: true });
  }
  const folder = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    await folder.sync();
  } finally {
    await folder.close();
  }
  return privateJSON(path);
}

async function runtimeKey(stateDir, initialized) {
  const path = join(stateDir, keyName);
  let stored = await privateJSON(path);
  if (!stored && initialized)
    throw new DemoError("Restore the original Documents runtime key before seeding again");
  if (!stored)
    stored = await publishOnce(stateDir, keyName, { key: randomBytes(32).toString("base64") });
  const key = stored?.key;
  if (
    typeof key !== "string" ||
    !/^[A-Za-z0-9+/]{43}=(?![\s\S])/.test(key) ||
    Buffer.from(key, "base64").toString("base64") !== key
  )
    throw new DemoError("Documents runtime key is invalid");
  return key;
}

function matches(existing, wanted, label) {
  if (existing !== undefined && !isDeepStrictEqual(existing, wanted))
    throw new DemoError(`Documents ${label} has drifted from its provisioned state`);
}

async function stage(name, run) {
  try {
    return await run();
  } catch (error) {
    if (error instanceof DemoError) throw error;
    const code =
      typeof error?.code === "string" &&
      /^(unauthenticated|forbidden|unavailable|invalid_argument|not_found|conflict|deadline_exceeded|cancelled|audit_unavailable|outcome_unknown)(?![\s\S])/.test(
        error.code,
      )
        ? " (" + error.code + ")"
        : "";
    throw new DemoError(`Documents ${name} failed${code}`);
  }
}

async function seed(withDemoDatabase, stateDir, signal) {
  const [{ provision }, { seedWorkspace }, manifest] = await Promise.all([
    import("./provision.mjs"),
    import("./seed-workspace.mjs"),
    readFile(new URL("./manifest.json", import.meta.url), "utf8").then(JSON.parse),
  ]);
  const values = parseEnv(await privateText(join(secretsDir, "stack.env")));
  const { HEIMDALL_POSTGRES_ADMIN_PASSWORD: password, HEIMDALL_OPENFGA_KEY: openfgaKey } = values;
  if (!password || !openfgaKey)
    throw new DemoError("Documents needs the initialized local stack secrets");
  const [adminKey, loginKey] = await Promise.all([
    privateText(join(secretsDir, "fixture-admin.key")),
    privateText(join(secretsDir, "login.key")),
  ]);
  await privateDirectory(stateDir, true);

  await stage("database setup", () =>
    withDemoDatabase({ password, stateDir, signal }, async ({ setupPool, databaseUrl }) => {
      const endpoint = URL.parse(databaseUrl);
      if (
        !endpoint ||
        !["postgres:", "postgresql:"].includes(endpoint.protocol) ||
        endpoint.hostname !== "127.0.0.1" ||
        endpoint.searchParams.has("host") ||
        endpoint.searchParams.has("hostaddr")
      )
        throw new DemoError("Documents needs a loopback runtime database");
      const runtimePath = join(stateDir, "runtime.json");
      const accountsPath = join(stateDir, "accounts.json");
      const [previous, previousAccounts] = await Promise.all([
        privateJSON(runtimePath),
        privateJSON(accountsPath),
      ]);
      const key = await runtimeKey(stateDir, !!previous || !!previousAccounts);
      if (
        previous &&
        (previous.key !== key ||
          previous.databaseUrl !== databaseUrl ||
          previous.openfgaKey !== openfgaKey ||
          previous.loginKey !== loginKey ||
          previous.config?.issuer !== issuer ||
          previous.config?.openfga?.url !== openfgaUrl ||
          !isDeepStrictEqual(previous.manifest, manifest) ||
          typeof previous.workspaceId !== "string" ||
          !/^[A-Za-z0-9_-]{1,128}(?![\s\S])/.test(previous.workspaceId))
      )
        throw new DemoError("Documents runtime settings have drifted from the local deployment");

      const { config, clientSecret, zitadelAPIAudience, users } = await stage(
        "provider provisioning",
        () =>
          provision({
            pool: setupPool,
            stateDir,
            issuer,
            openfgaUrl,
            openfgaKey,
            adminKey,
            loginKey,
            manifest,
            signal,
          }),
      );
      const settings = {
        config,
        manifest,
        databaseUrl,
        key,
        openfgaKey,
        clientSecret,
        zitadelAPIAudience,
        loginKey,
        ...(previous && { workspaceId: previous.workspaceId }),
      };
      matches(previous, settings, "runtime settings");
      matches(previousAccounts, users, "sample accounts");

      const pool = new Pool({ connectionString: databaseUrl, connectionTimeoutMillis: 5000 });
      pool.on("error", () => console.error("Documents runtime database connection unavailable"));
      let workspaceId;
      try {
        ({ workspaceId } = await stage("workspace seed", () =>
          seedWorkspace(settings, pool, users, signal),
        ));
      } finally {
        await pool.end();
      }
      signal.throwIfAborted();
      matches(await publishOnce(stateDir, "accounts.json", users), users, "sample accounts");
      const runtime = { ...settings, workspaceId };
      matches(await publishOnce(stateDir, "runtime.json", runtime), runtime, "runtime settings");
    }),
  );
  console.log(
    "Documents is seeded. Runtime settings and sample accounts are in " + relative(root, stateDir),
  );
}

function run(command, args, cwd, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    // Isolate the child's process group so a terminal signal is forwarded once.
    const child = spawn(command, args, { cwd, stdio: "inherit", detached: true });
    let timer;
    const send = (name) => {
      if (!child.pid) return;
      try {
        process.kill(-child.pid, name);
      } catch (error) {
        if (error.code !== "ESRCH") child.kill(name);
      }
    };
    const stop = () => {
      send(signal.reason);
      timer = setTimeout(() => send("SIGKILL"), 8000);
      timer.unref();
    };
    const clean = () => {
      signal.removeEventListener("abort", stop);
      clearTimeout(timer);
    };
    signal.addEventListener("abort", stop, { once: true });
    child.once("error", () => {
      clean();
      reject(new DemoError("Could not start the Documents process"));
    });
    child.once("close", (code) => {
      clean();
      if (signal.aborted || code === 0) resolve();
      else reject(new DemoError("The Documents process exited unsuccessfully"));
    });
  });
}

async function start(command, stateDir, signal) {
  await privateDirectory(stateDir, false);
  const path = join(stateDir, "runtime.json");
  await privateText(path);
  if (command === "ts") {
    await run(
      process.execPath,
      [fileURLToPath(new URL("./server.mjs", import.meta.url)), path],
      root,
      signal,
    );
    return;
  }

  const directory = await mkdtemp(join(tmpdir(), "heimdall-documents-"));
  try {
    const executable = join(directory, "documents");
    const goDirectory = join(root, "examples/support");
    // Run the actual server binary so the foreground process can stop its listener.
    await run(
      "go",
      ["build", "-mod=readonly", "-trimpath", "-o", executable, "./cmd/documents"],
      goDirectory,
      signal,
    );
    if (!signal.aborted) await run(executable, [path], goDirectory, signal);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** Run exactly one local Documents command. Database setup is injected by the launcher. */
export async function launch(withDemoDatabase, argv = process.argv.slice(2)) {
  const [command] = argv;
  if (argv.length !== 1 || !["seed", "ts", "go"].includes(command)) throw new DemoError(usage);
  const profile = process.env.HEIMDALL_DEMO_STACK ?? "compose";
  if (!["compose", "helm"].includes(profile))
    throw new DemoError("HEIMDALL_DEMO_STACK must be compose or helm");
  const stateDir = profile === "helm" ? join(secretsDir, "kind", "demo") : join(secretsDir, "demo");

  const lifetime = new AbortController();
  const handlers = signals.map((name) => [name, () => lifetime.abort(name)]);
  for (const [name, handler] of handlers) process.on(name, handler);
  try {
    if (command === "seed")
      await stage("seed", () => seed(withDemoDatabase, stateDir, lifetime.signal));
    else await stage("startup", () => start(command, stateDir, lifetime.signal));
  } catch (error) {
    if (!lifetime.signal.aborted) throw error;
  } finally {
    for (const [name, handler] of handlers) process.off(name, handler);
    if (lifetime.signal.aborted) process.exitCode = lifetime.signal.reason === "SIGINT" ? 130 : 143;
  }
}
