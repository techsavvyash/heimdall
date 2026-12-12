import assert from "node:assert/strict";
import { activate, withIdentityLab, matrix } from "./lab.mjs";
import { pairLab } from "./authority-host.mjs";
import { policyOptions, setup } from "./policy-host.mjs";
import { auditDecisions, receipts, verifyReceipts } from "./operations-audit.mjs";
import { withDelivery } from "./operations-siem.mjs";
import { verifyLifecycle } from "./operations-lifecycle.mjs";
import { evidence } from "../acceptance/evidence.mjs";

const processMode = process.argv[2] === "--process";
const operationsProof = { pairs: [], checks: 0 };
const observations = evidence();
let stage = "startup";
function report(mark) {
  if (mark === "checked") operationsProof.checks++;
  else {
    stage = mark;
    if (!processMode) console.log("Operations stage", mark, operationsProof.checks);
  }
}
async function operations(lab) {
  await activate(lab);
  report("migrations");
  await lab.db.activateAuthority();
  await lab.db.activatePolicies();
  await lab.db.installProduct();
  await withDelivery(lab, async ({ outage, recover, token }) => {
    const secrets = new Set([token]);
    const entries = [];
    for (const pair of matrix) {
      report("decisions");
      await pairLab(
        lab,
        pair,
        async (base) => {
          const ctx = await setup(base);
          const observe = observations.observer(lab.options.config, "O1", pair);
          const local = await auditDecisions(ctx, observe);
          for (const s of ctx.secrets) secrets.add(s);
          entries.push({ pair, local, observe, lifecycle: new Map() });
        },
        policyOptions(lab),
      );
      report("outage");
      const entry = entries.at(-1);
      await outage(pair, entry.local.workspace);
      // Leave the sink offline. New writes, including failed and recovered
      // operations, must continue to persist delivery rows.
      report("lifecycle");
      await verifyLifecycle(
        lab,
        pair,
        (name, result) => {
          assert(!entry.lifecycle.has(name));
          entry.lifecycle.set(name, result);
        },
        secrets,
      );
      assert.equal(entry.lifecycle.size, 6);
      operationsProof.pairs.push(pair.join("-"));
    }
    report("receipts");
    const { events, decisions } = await receipts(lab, secrets);
    for (const { pair, local, observe, lifecycle } of entries) {
      const record = observations.observer(lab.options.config, "O5", pair);
      for (const [name, entry] of lifecycle) {
        const journal = events.filter(
          (e) =>
            e.productId === (entry.productId ?? lab.options.config.productId) &&
            e.environment === (entry.environment ?? lab.options.config.environment) &&
            e.tenantId === entry.workspace &&
            e.operationId === entry.operationId,
        );
        assert(journal.length > 0, "Lifecycle operation missing its receipt");
        record(name, { ...entry, receiptIds: journal.map((e) => e.eventId) });
      }
      verifyReceipts(events, local, lifecycle.get("transfer-ownership-restart"), observe);
    }
    operationsProof.events = events.length;
    operationsProof.decisions = decisions;
    report("replay");
    const recovery = await recover((pair, lost, next) => {
      const observe = observations.observer(lab.options.config, "O1", pair);
      observe("siem-outage-and-replay", {
        workspace: lost.workspace,
        processes: [lost.pid, next.pid],
        operationId: lost.ids[0],
        outcome: "recovered",
        observations: {
          "local-commit": true,
          "intact-contents": true,
          "stable-event-ids": true,
          "reconciled-replay": true,
        },
        receiptIds: lost.ids,
      });
    });
    assert.equal(recovery.delivered, events.length);
    Object.assign(operationsProof, recovery);
  });
  report("cleanup");
}
try {
  await withIdentityLab(processMode, report, operations, {
    resources: "policy",
    signal: AbortSignal.timeout(900000),
  });
  assert.equal(operationsProof.pairs.length, 4);
  operationsProof.observations = observations.finish(
    !processMode && process.env.HEIMDALL_OPERATIONS_EVIDENCE,
    40,
  );
  console.log(JSON.stringify({ operationsProof }));
} catch (error) {
  console.error("Operations qualification failed at " + stage);
  if (!processMode) {
    console.error(error.name, error.code ?? "-", operationsProof.checks);
    if (error.code === "ERR_ASSERTION" && error.message.includes("result category")) {
      const kind = (v) => (v === undefined ? "success" : /^[a-z_]{1,32}$/.test(v) ? v : "other");
      console.error("Worker", kind(error.actual), "expected", kind(error.expected));
    }
    console.error(
      error.stack
        ?.split("\n")
        .filter((line) => line.trim().startsWith("at "))
        .slice(0, 9)
        .join("\n"),
    );
    if (
      error.code === "ERR_ASSERTION" &&
      (error.message.includes("result category") ||
        error.message.includes("worker ended") ||
        error.message.startsWith("Missing "))
    )
      console.error(error.message.split("\n")[0].slice(0, 100));
  }
  process.exitCode = 1;
}
