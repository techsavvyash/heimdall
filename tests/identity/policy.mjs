import assert from "node:assert/strict";
import { activate, withIdentityLab, matrix } from "./lab.mjs";
import { pairLab } from "./authority-host.mjs";
import { policyOptions, setup } from "./policy-host.mjs";
import { withConnector, outbound } from "./policy-outbound.mjs";
import { resources, lifecycle } from "./policy-resources.mjs";
import { roles } from "./policy-roles.mjs";
import { snapshots } from "./policy-snapshots.mjs";

const processMode = process.argv[2] === "--process";
const policyProof = { pairs: [], checks: 0 };
let stage = "startup";
function report(mark) {
  if (mark === "checked") policyProof.checks++;
  else {
    stage = mark;
    if (!processMode) console.log("Policy stage", mark, policyProof.checks);
  }
}

try {
  await withIdentityLab(
    processMode,
    report,
    async (lab) => {
      await activate(lab);
      report("migrations");
      await lab.db.activateAuthority();
      await lab.db.activatePolicies();
      const configured = policyOptions(lab);
      for (const pair of matrix) {
        report("workspaces");
        await pairLab(
          lab,
          pair,
          async (base) => {
            report("initialize");
            const ctx = await setup(base);
            report("snapshots");
            await snapshots(ctx);
            report("roles");
            await roles(ctx);
            report("resources");
            await withConnector(ctx, async (dispatch) => {
              const rows = await resources(ctx, dispatch);
              report("outbound");
              await outbound(ctx, rows, dispatch);
              report("lifecycle");
              await lifecycle(ctx, rows, dispatch);
            });
          },
          configured,
        );
        policyProof.pairs.push(pair.join("-"));
      }
      report("cleanup");
    },
    { resources: "policy", signal: AbortSignal.timeout(900000) },
  );
  assert.equal(policyProof.pairs.length, 4);
  console.log(JSON.stringify({ policyProof }));
} catch (error) {
  console.error("Policy qualification failed at " + stage);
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
      (error.message.includes("result category") || error.message.includes("worker ended"))
    )
      console.error(error.message.slice(0, 116));
    if (error.message.startsWith("Identity lab ")) console.error(error.message.slice(0, 96));
  }
  process.exitCode = 1;
}
