import assert from "node:assert/strict";
import { activate, withIdentityLab, matrix } from "./lab.mjs";
import { pairLab } from "./authority-host.mjs";
import { policyOptions, setup } from "./policy-host.mjs";
import { withConnector, outbound } from "./policy-outbound.mjs";
import { resources, lifecycle } from "./policy-resources.mjs";
import { resourceProfiles } from "./policy-resource-profiles.mjs";
import { roles } from "./policy-roles.mjs";
import { roleProfiles } from "./policy-role-profiles.mjs";
import { policyAudit } from "./policy-audit.mjs";
import { products } from "./policy-products.mjs";
import { evidence } from "../acceptance/evidence.mjs";
import { policyObserver } from "./policy-evidence.mjs";
import { snapshots } from "./policy-snapshots.mjs";

const processMode = process.argv[2] === "--process";
const parallel = process.argv[2] === "--parallel";
const policyProof = { pairs: [], checks: 0 };
const results = evidence();
function progress() {
  let stage = "startup";
  return {
    stage: () => stage,
    report(mark) {
      if (mark === "checked") policyProof.checks++;
      else {
        stage = mark;
        if (!processMode) console.log("Policy stage", mark, policyProof.checks);
      }
    },
  };
}

async function profiles(lab) {
  lab.report("role-profiles");
  await roleProfiles(lab, results, processMode);
  lab.report("resource-profiles");
  await resourceProfiles(lab, results, processMode);
}

function primary(report) {
  return withIdentityLab(
    processMode,
    report,
    async (lab) => {
      await activate(lab);
      report("migrations");
      await lab.db.activateAuthority();
      await lab.db.activatePolicies();
      const references = [];
      await lab.db.installProduct();
      const secrets = new Set();
      const configured = policyOptions(lab);
      for (const pair of matrix) {
        report("workspaces");
        await pairLab(
          lab,
          pair,
          async (base) => {
            report("initialize");
            const ctx = await setup(base);
            ctx.observe = policyObserver(results, lab, [ctx.a, ctx.b], ctx.workspace);
            ctx.results = results;
            references.push({ reader: ctx.reader, workspace: ctx.workspace, pair });
            report("snapshots");
            await snapshots(ctx);
            report("roles");
            await roles(ctx);
            report("resources");
            await withConnector(ctx, async (dispatch, prepare) => {
              const rows = await resources(ctx, prepare);
              report("outbound");
              await outbound(ctx, rows, dispatch);
              report("lifecycle");
              await lifecycle(ctx, rows, dispatch);
              for (const secret of ctx.secrets) secrets.add(secret);
            });
          },
          configured,
        );
        policyProof.pairs.push(pair.join("-"));
      }
      if (!parallel) await profiles(lab);
      report("products");
      await products(lab, references, results);
      report("audit");
      Object.assign(policyProof, await policyAudit(lab, secrets, policyProof.pairs.length));
      report("cleanup");
    },
    { resources: "policy", signal: AbortSignal.timeout(900000) },
  );
}

const main = progress();
const profile = progress();
let failed = main;
try {
  // Separate databases, issuer and fault proxies. Wait for both cleanups,
  // then require the same combined evidence as sequential qualification.
  const tasks = [primary(main.report)];
  if (parallel) {
    tasks.push(
      withIdentityLab(false, profile.report, profiles, {
        resources: "policy",
        signal: AbortSignal.timeout(900000),
      }),
    );
  }
  const outcomes = await Promise.allSettled(tasks);
  for (const [i, outcome] of outcomes.entries()) {
    if (outcome.status === "rejected") {
      failed = i === 0 ? main : profile;
      throw outcome.reason;
    }
  }
  assert.equal(policyProof.pairs.length, 4);
  results.finish(process.env.HEIMDALL_POLICY_EVIDENCE, 140);
  console.log(JSON.stringify({ policyProof }));
} catch (error) {
  console.error("Policy qualification failed at " + failed.stage());
  if (!processMode) {
    console.error(error.name, error.code ?? "-", policyProof.checks);
    console.error(
      error.stack
        ?.split("\n")
        .filter((line) => line.trim().startsWith("at "))
        .slice(0, 8)
        .join("\n"),
    );
    if (
      error.code === "ERR_ASSERTION" &&
      (error.message.includes("result category") ||
        error.message.includes("worker ended") ||
        error.message.startsWith("Missing audit decision"))
    )
      console.error(error.message.slice(0, 116));
    if (error.message.startsWith("Identity lab ")) console.error(error.message.slice(0, 96));
  }
  process.exitCode = 1;
}
