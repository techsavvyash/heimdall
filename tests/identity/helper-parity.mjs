import assert from "node:assert/strict";
import { evidence } from "../acceptance/evidence.mjs";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { activate, openPair, login, withIdentityLab } from "./lab.mjs";

const actions = ["invoice.read", "invoice.approve"];
const [read, write] = actions;
// A bound identity always checks its backend on each call. Its verifier
// gives the resulting request principal a five-second execution window.
const freshness = 5000;
const actor = "reader";
const shared = { actor };
const errors = [
  "invalid_argument",
  "forbidden",
  "unavailable",
  "unauthenticated",
  "audit_unavailable",
];
async function compare(lab, worker, credential, workspace, dir) {
  const scope = { ...shared, workspace };
  const command = (op, more, expected) => worker.call(op, { ...scope, ...more }, expected);
  const refusal = async (op, more) => {
    const result = await command(op, more, errors);
    assert(result.refused);
    return result.refused;
  };
  const signIn = () => command("authenticate", { credential });
  const verify = () => command("can", { permission: read });
  await signIn();
  const report = {
    roles: (await command("roles")).roles,
    decisions: (await command("policy.batch", { input: actions })).decisions,
    permissions: (await command("policy.permissions")).permissions,
    allowed: (await verify()).allowed,
    denied: (await command("can", { permission: write })).allowed,
    require: await refusal("require", { permission: write }),
    invalid: await refusal("can", { permission: "unknown.permission" }),
    missing: await refusal("verify", { raw: actor }),
  };
  await command("require", { permission: read });
  await signIn();
  lab.graph.online(false);
  try {
    report.authorization = await refusal("can", { permission: read });
  } finally {
    lab.graph.online(true);
  }
  await signIn();
  const role = new URL(lab.db.writerURL).username;
  assert(/^heimdall_identity_[0-9a-f]{24}_writer$/.test(role));
  await lab.sql.query(`REVOKE INSERT ON heimdall.audit_events FROM ${role}`);
  try {
    report.audit = await refusal("can", { permission: read });
  } finally {
    await lab.sql.query(`GRANT INSERT ON heimdall.audit_events TO ${role}`);
  }

  // Measure the production principal's own validation time. Use one request
  // until the exclusive freshness boundary, then authenticate anew.
  const identity = await signIn();
  const { validatedAt, expiresAt } = await command("timing");
  assert(Number.isSafeInteger(validatedAt) && expiresAt > validatedAt + freshness);
  const boundary = validatedAt + freshness;
  report.before = (await verify()).allowed;
  assert(Date.now() < boundary);
  await delay(Math.max(0, boundary - Date.now() + 10));
  report.stale = await refusal("can", { permission: read });
  await signIn();
  assert((await verify()).allowed);
  const { manifest, config } = lab.options;
  const fixture = {
    manifest,
    workspace,
    actions,
    at: validatedAt,
    options: {
      issuer: config.issuer,
      environment: config.environment,
      policyVersion: "identity-v1",
      identityFreshnessMs: freshness,
      clientPolicies: [
        {
          clientId: identity.clientId,
          principals: ["human"],
          modes: ["independent"],
          administration: ["roles.list"],
          allGranted: true,
        },
      ],
      identities: [
        { label: actor, subject: identity.subject, clientId: identity.clientId, expiresAt },
      ],
      members: [{ workspaceId: workspace, subject: identity.subject, roles: ["viewer"] }],
    },
  };
  const params = {
    input: JSON.stringify(fixture),
    timeout: 15000,
    env: { PATH: process.env.PATH },
    stdio: "pipe",
  };
  const output =
    worker.language === "ts"
      ? execFileSync(process.execPath, [join(dir, "helper.mjs")], params)
      : execFileSync(join(dir, "helper-native"), [], params);
  const { pid, unsupported, expired, ...simulated } = JSON.parse(output);
  assert(pid > 0 && pid !== worker.pid);
  assert.equal(unsupported, true);
  assert.equal(expired, "unauthenticated");
  assert.deepEqual(simulated, report);
  assert.equal(report.allowed, true);
  assert.equal(report.denied, false);
  assert.equal(report.stale, "unavailable");
  assert.equal(report.missing, "unauthenticated");
  assert.equal(report.authorization, "unavailable");
  assert.equal(report.audit, "audit_unavailable");
  assert.deepEqual(report.decisions, [
    { permission: read, allowed: true },
    { permission: write, allowed: false },
  ]);
  return Object.keys(report).length;
}

export async function compareInstalled(dir) {
  let checks = 0;
  let stage = "compile";
  const comparisons = {};
  const results = evidence();
  try {
    await withIdentityLab(
      false,
      (mark) => {
        if (mark === "checked") checks++;
        else stage = mark;
      },
      async (lab) => {
        await activate(lab);
        await openPair(
          lab,
          ["ts", "go"],
          async (a, b) => {
            stage = "membership";
            const operator = await login(lab, a, b);
            const { workspaceId } = await b.call("create", {
              actor: "operator",
              name: "Helpers",
              key: randomUUID(),
            });
            const { credential } = await login(lab, a, b, { actor, user: lab.users.reader });
            await a.call("authenticate", { actor: "operator", credential: operator.credential });
            const result = await a.call("add", {
              actor: "operator",
              workspace: workspaceId,
              target: lab.users.reader.id,
              roles: ["viewer"],
              key: randomUUID(),
            });
            assert.equal(result.status, "confirmed");
            for (const worker of [a, b]) {
              stage = worker.language;
              comparisons[stage] = await compare(lab, worker, credential, workspaceId, dir);
              results.observer(lab.options.config, "O4", [stage])(
                "production-entry-point-isolation",
                {
                  workspace: workspaceId,
                  operationId: result.operationId,
                  processes: [worker.pid],
                  outcome: "isolated",
                  observations: ["no-test-identity", "no-environment-fallback"],
                },
              );
              results.observer(lab.options.config, "O4", [stage])(
                "test-helper-real-adapter-parity",
                {
                  workspace: workspaceId,
                  operationId: result.operationId,
                  processes: [worker.pid],
                  outcome: "parity",
                  observations: ["independently-compared", "decisions", "boundary-times", "errors"],
                },
              );
            }
            const { rows } = await lab.sql.query(
              "SELECT count(*)::int AS n FROM heimdall.audit_decisions WHERE resolution='pending'",
            );
            assert.equal(rows[0].n, 0);
          },
          lab.options,
        );
      },
      {
        signal: AbortSignal.timeout(240000),
        installed: {
          ts: join(dir, "identity-worker.mjs"),
          go: join(dir, "worker-native"),
          testIdentity: actor,
        },
      },
    );
    const observations = results.finish(process.env.HEIMDALL_PARITY_EVIDENCE, 4);
    console.log(JSON.stringify({ helperParity: { checks, comparisons, observations } }));
  } catch (error) {
    console.error("Helper comparison failed", stage, error.code, checks);
    console.error(
      error.stack
        ?.split("\n")
        .filter((line) => line.trim().startsWith("at "))
        .slice(0, 7)
        .join("\n"),
    );
    if (error.code === "ERR_ASSERTION" && error.message.includes("result category"))
      console.error(error.message.split("\n")[0].slice(0, 90));
    process.exitCode = 1;
  }
}
