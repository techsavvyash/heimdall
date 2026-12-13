import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { HeimdallError } from "../../sdk/typescript/dist/index.js";
import { evidence } from "../acceptance/evidence.mjs";
import { exercise, verifyLaunchers } from "./documents-browser.mjs";
import { empty, products, restore, save } from "./products.mjs";

const stack = process.env.HEIMDALL_DEMO_STACK;
const [stage, temp] = process.argv.slice(2);
const sessions = join(temp, "sessions.json");
const checks = evidence();
let step = "input";
function mark(label) {
  step = label;
}

async function verifyPins() {
  const releases = JSON.parse(await readFile("deploy/verification/versions.json", "utf8"));
  const images = new Set((await readFile(join(temp, "images"), "utf8")).trim().split(/\s+/));
  const expected = ["zitadel", "zitadelLogin", "openfga", "postgres"].map(
    (key) => releases[key].image,
  );
  assert(expected.every((image) => images.has(image)));
  assert.equal(images.size, 5);
  assert([...images].every((image) => /@sha256:[a-f0-9]{64}$/.test(image)));
  assert([...images].some((image) => image.startsWith("caddy:")));
}

async function run() {
  assert(["compose", "helm"].includes(stack) && ["empty", "install", "upgrade"].includes(stage));
  mark("pinned images");
  await verifyPins();
  if (stage === "empty") {
    mark("absence of seeded identities");
    await empty();
    await save(join(temp, "baseline.json"), { empty: true, stack });
    return;
  }
  assert.deepEqual(await restore(join(temp, "baseline.json")), { empty: true, stack });
  const upgrade = stage === "upgrade";
  if (!upgrade) await verifyLaunchers(mark);
  mark("product setup and graph comparison");
  await products(temp, upgrade, async (state) => {
    const prior = upgrade ? await restore(sessions) : null;
    const rows = await exercise(state, temp, prior, mark);
    if (!upgrade) {
      await save(sessions, rows);
      return;
    }
    mark("acceptance records");
    const { config, workspaceId } = state.apps[0].settings;
    for (const sdk of ["ts", "go"]) {
      const record = checks.observer(config, "O2", [sdk], stack);
      const processInfo = (data) => {
        const products = data.filter((row) => row.sdk === sdk);
        assert.deepEqual(
          products.map((row) => row.product),
          ["documents", "archive"],
        );
        const receiptIds = products.flatMap((row) => row.receiptIds);
        assert(receiptIds.length && new Set(receiptIds).size === receiptIds.length);
        return {
          workspace: workspaceId,
          processes: [products[0].pid],
          operationId: receiptIds[0],
          receiptIds,
        };
      };
      record("clean-install", {
        ...processInfo(prior),
        outcome: "installed",
        observations: [
          "pinned-services",
          "readiness",
          "both-products",
          "smoke-deny-and-revoke",
          "durable-audit",
        ],
      });
      const after = processInfo(rows);
      if (stack === "helm")
        record("repeat-chart-upgrade", {
          ...after,
          outcome: "upgraded",
          observations: [
            "no-demo-users",
            "same-grants",
            "same-credentials",
            "persisted-identities",
          ],
        });
      else
        record("repeat-seed-and-restart", {
          ...after,
          outcome: "idempotent",
          observations: ["same-grants", "same-credentials"],
        });
    }
    const observations = checks.finish(process.env.HEIMDALL_ADOPTION_EVIDENCE, 4);
    console.log(
      JSON.stringify({
        adoptionProof: {
          stack,
          sdks: ["ts", "go"],
          products: ["documents", "archive"],
          observations,
        },
      }),
    );
  });
}
try {
  await run();
  console.log("Verified", stack, stage);
} catch (error) {
  const location = error.stack?.match(
    /\/(documents-browser|documents|products|evidence|seed-workspace|provision|database)\.mjs:\d+:\d+/,
  )?.[0];
  // Keep tokens, provider responses and deployment paths out of the workflow log.
  const operation = error.stack?.match(
    /\bat (?:async )?(provisionApplication|provisionProject|provisionOpenFGA)\b/,
  )?.[1];
  console.error(
    "Adoption check failed",
    stack,
    stage,
    step,
    location ?? "",
    operation ?? "",
    error instanceof HeimdallError ? error.code : "",
  );
  process.exitCode = 1;
}
