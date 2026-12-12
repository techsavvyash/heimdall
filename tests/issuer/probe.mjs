import assert from "node:assert/strict";
import { probeHumans } from "./humans.mjs";
import { probeMachines } from "./machines.mjs";
import { createFixture } from "./provider.mjs";
import { issuerImages, withIssuer } from "./stack.mjs";

const firstMachineGrantAfterKeyRemoval = [];

async function qualify(stack) {
  const fixture = await createFixture(stack);
  const humans = await probeHumans(fixture);
  const { firstGrantAfterKeyRemoval, ...machines } = await probeMachines(fixture, stack.issuer);
  firstMachineGrantAfterKeyRemoval.push(firstGrantAfterKeyRemoval);
  return { humans, machines };
}

const observation = await withIssuer(qualify);
// Complete the same trial on a second clean database, then fail on purpose.
// withIssuer checks for leaked resources in its cleanup path before rejection.
const injected = new Error("Injected issuer lab callback failure");
await assert.rejects(
  withIssuer(async (stack) => {
    assert.deepEqual(await qualify(stack), observation);
    throw injected;
  }),
  (error) => error === injected,
);

console.log(
  JSON.stringify(
    {
      images: issuerImages,
      node: process.version,
      cleanRuns: 2,
      cleanupAfterSuccessAndInjectedFailure: true,
      firstMachineGrantAfterKeyRemoval,
      ...observation,
    },
    null,
    2,
  ),
);
