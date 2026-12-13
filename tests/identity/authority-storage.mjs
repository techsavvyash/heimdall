import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { withGraph } from "./graph.mjs";
import { withSessionDatabase } from "../sessions/lab.mjs";

// Use the disposable administrator only for fixture seeding and failure injection.
// The public pair matrix runs as a separate restricted database role.
function invoke(step, command, args, cwd, vars) {
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    GOTOOLCHAIN: process.env.GOTOOLCHAIN,
    GOMAXPROCS: process.env.GOMAXPROCS,
    ...vars,
  };
  let result;
  try {
    result = execFileSync(command, args, {
      cwd,
      env,
      encoding: "utf8",
      timeout: 180000,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (e) {
    // The child environment contains only a disposable database identity.
    // Never echo credentials, provider responses or arbitrary database errors.
    const failure = String(e.stdout)
      .split("\n")
      .filter((line) =>
        /^(--- FAIL: Test[A-Za-z]+ |FAIL\s+github.com\/techsavvyash\/heimdall\/sdk\/go\/internal\/\w+\s)/.test(
          line,
        ),
      )
      .map((line) => line.slice(0, 90));
    if (failure.length) console.error(failure.join("\n"));
    throw new Error("Authority storage check failed during " + step);
  }
  if (/--- SKIP:|no tests to run|\d+ skipped|No test files found/i.test(result))
    throw new Error("Incomplete authority storage check during " + step);
  if (command === "go") {
    const pattern = args[args.indexOf("-run") + 1];
    for (const name of pattern.slice(2, -2).split("|"))
      if (!result.includes("--- PASS: " + name + " ("))
        throw new Error("Missing PostgreSQL test " + name);
  } else {
    const run = JSON.parse(readFileSync(args[args.indexOf("--outputFile") + 1], "utf8"));
    if (
      !run.success ||
      run.numPendingTests ||
      run.numTodoTests ||
      !run.numPassedTests ||
      run.testResults.length !== args.filter((a) => a.endsWith(".test.ts")).length
    )
      throw new Error("Missing PostgreSQL suite during " + step);
  }
  console.log("Authority storage passed", step);
}
const go = (step, tests, packages, vars) =>
  invoke(
    step,
    "go",
    [
      "test",
      "-race",
      "-mod=readonly",
      "-count=1",
      "-v",
      "-run",
      "^(" + tests + ")$",
      ...packages.map((p) => "./internal/" + p),
    ],
    "sdk/go",
    vars,
  );
const ts = (step, args, vars) => {
  const folder = mkdtempSync(join(tmpdir(), "heimdall-authority-"));
  try {
    invoke(
      step,
      "pnpm",
      [
        "exec",
        "vitest",
        "run",
        "--reporter=json",
        "--outputFile",
        join(folder, "summary.json"),
        ...args,
      ],
      "sdk/typescript",
      vars,
    );
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
};
// Use a separate database so the retention-quota injection cannot alter the
// workspace and recovery fixtures. Run each SDK with the runtime grants only.
await withSessionDatabase(async ({ dbURL, adminURL, activate }) => {
  await activate();
  const vars = {
    HEIMDALL_TEST_RETAINED_RUNTIME_URL: dbURL,
    HEIMDALL_TEST_RETAINED_RUNTIME_ADMIN: adminURL,
    HEIMDALL_TEST_RETAINED_RUNTIME_FRESH: "1",
  };
  ts(
    "TypeScript retained snapshot rollback and exact retry",
    ["test/postgres-retained-runtime.test.ts"],
    vars,
  );
  go(
    "Go retained snapshot rollback and exact retry",
    "TestRetainedSnapshotBatchAtomicCommit",
    ["postgres"],
    vars,
  );
});
await withSessionDatabase(async ({ adminURL, activate, activateAuthority, activatePolicies }) => {
  await activate();
  go("managed upgrade and writer gate", "TestMembershipGenerationUpgrade", ["postgres"], {
    HEIMDALL_TEST_MEMBERSHIP_GENERATION_UPGRADE_URL: adminURL,
  });
  await activateAuthority();
  const settings = {
    HEIMDALL_TEST_MEMBERSHIP_GENERATION_DATABASE_URL: adminURL,
    HEIMDALL_TEST_DELEGATION_DB: adminURL,
    HEIMDALL_TEST_ISSUING_AGENT_DB: adminURL,
    HEIMDALL_SESSION_AGENT_TEST_DB: adminURL,
    HEIMDALL_TEST_DELEGATION_PAIR_SCOPE: randomUUID(),
  };
  const delegation = "test/v06-delegation.test.ts";
  ts(
    "TypeScript lifecycle, barriers and seed",
    [
      delegation,
      "test/sessions-v06-agent-cutoff.test.ts",
      "test/postgres-membership-generations.test.ts",
    ],
    { ...settings, HEIMDALL_TEST_DELEGATION_PAIR: "seed" },
  );
  go(
    "Go lifecycle, barriers and revoke",
    [
      "TestMembershipGenerationLive",
      "TestPostgresIssuingAgentBinding",
      "TestPostgresDelegationFixtures",
      "TestPostgresDelegationPair",
      "TestPostgresRejectsChangedObservedRevision",
      "TestPostgresRefusesExpiredStagedMutation",
      "TestPostgresAgentClientCutoff",
    ].join("|"),
    ["postgres", "delegation", "sessionsv06", "agents"],
    { ...settings, HEIMDALL_TEST_DELEGATION_PAIR: "revoke" },
  );
  ts("TypeScript observes Go revocation", [delegation], {
    ...settings,
    HEIMDALL_TEST_DELEGATION_PAIR: "check",
  });
  await activatePolicies();
  const sql = { HEIMDALL_TEST_RESOURCE_DATABASE_URL: adminURL };
  go(
    "Go resource recovery and retirement",
    "TestPostgresRecoveryAndRetirement",
    ["resources"],
    sql,
  );
  await withGraph(false, async (graph) => {
    ts(
      "TypeScript resource recovery, live workspace roles and migration",
      ["test/resource-runtime.test.ts", "test/role-policy-live.test.ts"],
      {
        ...sql,
        HEIMDALL_ROLEPOLICY_TEST_DATABASE_URL: adminURL,
        HEIMDALL_ROLEPOLICY_TEST_OPENFGA_URL: graph.directUrl,
        HEIMDALL_ROLEPOLICY_TEST_OPENFGA_KEY: graph.key,
      },
    );
  });
});
