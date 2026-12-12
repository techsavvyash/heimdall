import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { activate, withIdentityLab, matrix } from "./lab.mjs";
import { authorityOptions, pairLab } from "./authority-host.mjs";
import { credentials } from "./authority-credentials.mjs";
import { delegations, depthOne } from "./authority-delegations.mjs";
import { evidence } from "../acceptance/evidence.mjs";
import { exerciseDeadlineContract } from "./authority-contract.mjs";
import { observeAuthority, prepareAuthorityEvidence } from "./authority-evidence.mjs";
import { bearerCutoff, incompatibleActivation } from "./authority-cutoffs.mjs";

function verifiedPeers(processMode) {
  const opts = { encoding: "utf8", timeout: 60000, stdio: ["ignore", "pipe", "ignore"] };
  const peers = JSON.parse(
    processMode
      ? execFileSync("/app/spiffe-host", [], opts)
      : execFileSync("go", ["run", "-mod=readonly", "./testdata/spiffe-host"], {
          ...opts,
          cwd: "sdk/go",
        }),
  );
  assert(peers.original.spiffeId === "spiffe://workloads.example/lab/operations");
  assert(
    peers.original.spiffeId === peers.rotated.spiffeId &&
      peers.original.senderBinding !== peers.rotated.senderBinding,
  );
  assert(peers.other.spiffeId === "spiffe://untrusted.example/lab/operations");
  for (const peer of Object.values(peers)) assert.match(peer.senderBinding, /^[A-Za-z0-9_-]{43}$/);
  return peers;
}

// Run each startup in its own process. A failed startup must never leave an
// independently usable, less restrictive SDK behind.
async function startup(lab, override, expected) {
  for (const language of ["ts", "go"]) {
    const p = lab.open(language);
    try {
      const options = authorityOptions(lab);
      Object.assign(options.authority, override);
      await p.call("init", { options }, expected);
    } finally {
      await p.close();
    }
  }
}
async function configure(lab) {
  await activate(lab);
  await startup(lab, {}, "unavailable");
  await lab.db.activateAuthority();
  for (const delegation of [
    undefined,
    { maxDepth: 1 },
    { maxLifetimeMs: 1000 },
    { maxDepth: 0, maxLifetimeMs: 1000 },
    { maxDepth: 33, maxLifetimeMs: 1000 },
    { maxDepth: 1, maxLifetimeMs: 0 },
  ])
    await startup(lab, { delegation }, "invalid_argument");
  await startup(lab, { trustDomain: "" }, "invalid_argument");
  await startup(lab, { trustDomain: undefined, delegation: { maxDepth: 1, maxLifetimeMs: 1000 } });
}

async function audit({ sql, users, options, raw }, secrets) {
  const { rows } = await sql.query(`SELECT e.event,d.event_id AS queued FROM heimdall.audit_events e
    LEFT JOIN heimdall.audit_deliveries d ON (e.product_id,e.environment,e.event_id)=(d.product_id,d.environment,d.event_id)
      AND d.sink_id='siem'`);
  const requests = new Map(),
    completions = new Map(),
    actions = new Set(),
    directions = new Set();
  for (const s of [
    raw,
    options.adminToken,
    options.loginToken,
    options.clientSecret,
    ...Object.values(users).map((u) => u.password),
  ]) {
    assert(s);
    secrets.add(s);
  }
  let maxDepth = 0;
  const forbidden = (value) => {
    if (!value || typeof value !== "object") return secrets.has(value);
    return Object.values(value).some(forbidden);
  };
  for (const { event, queued } of rows) {
    const serialized = Buffer.from(event.payload, "base64url").toString();
    const e = JSON.parse(serialized);
    assert(queued === e.eventId, "Missing SIEM outbox entry");
    assert(
      e.productId === options.config.productId && e.environment === options.config.environment,
    );
    assert(
      !forbidden(e) && !serialized.includes("PRIVATE KEY"),
      "Unexpected secret in an audit record",
    );
    actions.add(e.action + "." + e.outcome);
    if (e.eventType === "heimdall.authorization.requested") {
      assert(!requests.has(e.decisionId));
      requests.set(e.decisionId, e);
    }
    if (e.eventType !== "heimdall.authorization.completed") continue;
    assert(!completions.has(e.decisionId));
    completions.set(e.decisionId, e);
    const x = e.actor.execution;
    if (
      !x ||
      e.outcome !== "allow" ||
      !["invoice.read", "invoice.approve", "invoice.delete"].includes(e.action)
    )
      continue;
    assert.equal(x.workspaceId, e.tenantId);
    assert(x.executionDigest && x.workloadDigest && x.clientId);
    const kind = e.actor.kind === "user" ? "human" : e.actor.kind;
    assert.equal(!!x.credentialDigest, kind === "agent");
    if (x.mode === "delegated") {
      assert(x.lineage.length && e.actor.subject !== x.authority.subject);
      maxDepth = Math.max(maxDepth, x.lineage.length);
      directions.add(x.authority.kind + "-" + kind);
    } else {
      assert.equal(e.actor.subject, x.authority.subject);
      assert.equal(x.lineage.length, 0);
      if (x.mode === "instructed")
        assert(x.initiator && x.instructionDigest && e.actor.subject !== x.initiator.subject);
      directions.add(x.mode);
    }
  }
  assert.equal(requests.size, completions.size);
  for (const [id, request] of requests) {
    const completion = completions.get(id);
    assert(
      completion &&
        completion.action === request.action &&
        completion.requestId === request.requestId,
    );
    if (request.action === "executions.bind") {
      assert(
        request.actor.assignment && request.actor.assignment.executionDigest === request.target.id,
      );
      assert.deepEqual(request.actor, completion.actor);
    }
  }
  for (const action of [
    "agents.register.allow",
    "agents.register.deny",
    "agents.rotate_credential.allow",
    "agents.disable.allow",
    "agents.revoke_credential.allow",
    "executions.bind.allow",
    "executions.bind.deny",
    "membership.assign_roles.allow",
    "sessions.revoke_by_client.allow",
    "delegation.create.allow",
    "delegation.create.deny",
    "delegation.restrict.allow",
    "delegation.revoke.allow",
    "instruction.authorize.allow",
    "instruction.authorize.deny",
    "invoice.read.allow",
    "invoice.read.deny",
    "invoice.delete.allow",
    "invoice.delete.deny",
  ])
    assert(actions.has(action), "Missing audit decision " + action);
  assert.deepEqual(
    directions,
    new Set([
      "human-human",
      "human-agent",
      "agent-human",
      "agent-agent",
      "independent",
      "instructed",
    ]),
  );
  assert.equal(maxDepth, 3);
  return { decisions: completions.size, events: rows.length };
}

const processMode = process.argv[2] === "--process";
const evidencePath = processMode ? undefined : process.env.HEIMDALL_AUTHORITY_EVIDENCE;
const results = processMode || evidencePath ? evidence() : undefined;
const authorityProof = { pairs: [], checks: 0 };
let stage = "setup";
const report = (mark) => {
  if (mark === "checked") authorityProof.checks++;
  else {
    stage = mark;
    if (!processMode) console.log("Authority stage", stage, authorityProof.checks);
  }
};
try {
  if (evidencePath) {
    // The release candidate runs the exact clock assertion with Go and Vitest
    // locally or in CI. The private image runs the live dispatch/refusal checks
    // against the persisted deadline using its installed SDK workers.
    report("exact-deadline contract");
    exerciseDeadlineContract();
  }
  const peers = verifiedPeers(processMode);
  await withIdentityLab(
    processMode,
    report,
    async (lab) => {
      report("configure");
      await configure(lab);
      if (results) await prepareAuthorityEvidence(lab);
      const secrets = new Set();
      function collect(ctx) {
        for (const [ref, assignment] of Object.entries(ctx.host.proofs)) {
          secrets.add(ref);
          if (assignment.senderBinding) secrets.add(assignment.senderBinding);
        }
        for (const s of ctx.secrets) secrets.add(s);
      }
      report("depth");
      const single = authorityOptions(lab);
      single.authority.delegation.maxDepth = 1;
      delete single.authority.trustDomain;
      for (const pair of matrix) {
        await pairLab(
          lab,
          pair,
          async (ctx) => {
            await depthOne(ctx, peers.original, results && observeAuthority(ctx, results));
            collect(ctx);
          },
          single,
        );
      }
      for (const pair of matrix) {
        report("workspaces");
        await pairLab(lab, pair, async (ctx) => {
          const proof = results && observeAuthority(ctx, results);
          await credentials(ctx, report, peers, proof);
          await delegations(ctx, report, proof);
          if (proof) {
            report("bearer cutoff");
            await bearerCutoff(ctx, proof);
            report("incompatible profile activation");
            await incompatibleActivation(ctx, proof);
          }
          collect(ctx);
        });
        authorityProof.pairs.push(pair.join("-"));
      }
      report("audit");
      Object.assign(authorityProof, await audit(lab, secrets));
      report("cleanup");
    },
    { resources: true, signal: AbortSignal.timeout(900000) },
  );
  if (results) authorityProof.observations = results.finish(evidencePath, 168);
  console.log(JSON.stringify({ authorityProof }));
} catch (error) {
  console.error("Authority qualification failed at " + stage);
  if (!processMode) {
    console.error(error.name, error.code ?? "-", authorityProof.checks);
    console.error(
      error.stack
        ?.split("\n")
        .filter((line) => line.trim().startsWith("at "))
        .slice(0, 6)
        .join("\n"),
    );
    if (
      error.code === "ERR_ASSERTION" &&
      (error.message.includes("result category") ||
        error.message.includes("worker ended") ||
        error.message.startsWith("Missing audit decision"))
    )
      console.error(error.message.slice(0, 116));
  }
  process.exitCode = 1;
}
