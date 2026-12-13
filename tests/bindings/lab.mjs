import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { issuerImages } from "../issuer/lifecycle.mjs";
import { withIssuer } from "../issuer/stack.mjs";
import { withProcessIssuer } from "../issuer/process-stack.mjs";

const { Pool } = createRequire(new URL("../../sdk/typescript/package.json", import.meta.url))("pg");

export async function withDatabase(databaseURL, run) {
  const pool = new Pool({
    connectionString: databaseURL,
    max: 2,
    connectionTimeoutMillis: 2000,
    statement_timeout: 5000,
  });
  pool.on("error", () => {});
  try {
    return await run(pool);
  } finally {
    await pool.end();
  }
}

function docker(args, env = {}) {
  return execFileSync("docker", args, {
    env: { ...process.env, ...env },
    encoding: "utf8",
    timeout: 120000,
  }).trim();
}
export async function withLab(processMode, run, options) {
  if (processMode) return withProcessIssuer(run, options);
  const password = randomBytes(24).toString("hex");
  const container = docker(
    [
      "run",
      "--detach",
      "--rm",
      "--tmpfs",
      "/var/lib/postgresql:rw,size=256m",
      "-p",
      "127.0.0.1::5432",
      "-e",
      "PGDATA=/var/lib/postgresql/heimdall",
      "-e",
      "POSTGRES_PASSWORD",
      issuerImages.postgres,
    ],
    { POSTGRES_PASSWORD: password },
  );
  try {
    const address = docker(["port", container, "5432/tcp"]);
    assert.match(address, /^127\.0\.0\.1:\d+$/);
    const databaseURL =
      "postgresql://postgres:" + password + "@" + address + "/postgres?sslmode=disable";
    await withDatabase(databaseURL, async (pool) => {
      for (let n = 0; n < 100; n++) {
        if (
          await pool.query("SELECT 1").then(
            () => true,
            () => false,
          )
        )
          return;
        await delay(100);
      }
      throw new Error("Binding lab database startup timed out");
    });
    return await withIssuer(
      (stack) => run({ ...stack, databaseURL, databaseContainer: container }),
      options,
    );
  } finally {
    docker(["rm", "-f", "-v", container]);
  }
}

export async function withBinaries(processMode, languages, run) {
  if (processMode) return run({ ts: "/app/sdk/typescript/worker.mjs", go: "/app/worker-go" });
  const tmp = await mkdtemp(join(tmpdir(), "heimdall-bindings-"));
  try {
    const worker = "node_modules/.cache/binding-worker.mjs";
    const go = join(tmp, "go-worker");
    if (languages.includes("ts")) {
      execFileSync("pnpm", [
        "--filter",
        "@techsavvyash/heimdall-sdk",
        "exec",
        "rolldown",
        "test/fixtures/binding-worker.ts",
        "--platform",
        "node",
        "--format",
        "esm",
        "--external",
        "pg",
        "--file",
        worker,
      ]);
    }
    if (languages.includes("go"))
      execFileSync("go", ["build", "-trimpath", "-o", go, "./internal/binding/testdata/worker"], {
        cwd: "sdk/go",
      });
    return await run({ ts: join("sdk/typescript", worker), go });
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

export function worker(language, paths, databaseURL, watchdogMs = 9000) {
  const child = spawn(
    language === "ts" ? process.execPath : paths.go,
    language === "ts" ? [paths.ts] : [],
    {
      env: {
        HEIMDALL_BINDING_DATABASE_URL: databaseURL,
        PATH: process.env.PATH,
        ...(paths.testIdentity
          ? { HEIMDALL_TEST_IDENTITY: paths.testIdentity, NODE_ENV: "test" }
          : {}),
      },
      stdio: ["pipe", "pipe", "inherit"],
    },
  );
  const exited = once(child, "exit");
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const request = async (scope, request, expected) => {
    child.stdin.write(JSON.stringify({ scope, request }) + "\n");
    const { done, value } = await Promise.race([
      lines.next(),
      delay(watchdogMs, { done: true }, { ref: false }),
    ]);
    assert(!done, language + " worker ended or timed out at " + request.op);
    const result = JSON.parse(value);
    if (Array.isArray(expected)) {
      assert(
        expected.includes(result.error),
        language + " " + request.op + " concurrent result category",
      );
      if (result.error !== undefined) {
        assert(!result.ok);
        return { refused: result.error };
      }
      expected = undefined;
    }
    assert.equal(result.error, expected, language + " " + request.op + " result category");
    if (expected === undefined) {
      assert(result.ok && typeof result.ok === "object");
      return result.ok;
    }
    assert(!result.ok);
    if (expected === "outcome_unknown" && result.operationId) {
      assert.match(result.operationId, /^[a-zA-Z0-9_-]{1,128}$/);
      return { operationId: result.operationId };
    }
  };
  return {
    request,
    pid: child.pid,
    async close() {
      child.stdin.end();
      const exit = await Promise.race([exited, delay(3000, null, { ref: false })]);
      if (!exit) child.kill("SIGKILL");
      assert.equal(exit?.[0], 0, "Binding worker failed to exit cleanly");
    },
  };
}
