import assert from "node:assert/strict";
import { probeHumans } from "./humans.mjs";
import { issuerImages } from "./lifecycle.mjs";
import { probeMachines } from "./machines.mjs";
import { withProcessIssuer } from "./process-stack.mjs";
import { createFixture } from "./provider.mjs";
import { withIssuer } from "./stack.mjs";

async function probe(withStack, runtime) {
  const firstMachineGrantAfterKeyRemoval = [];

  async function qualify(stack) {
    const fixture = await createFixture(stack);
    const humans = await probeHumans(fixture);
    const { firstGrantAfterKeyRemoval, ...machines } = await probeMachines(fixture, stack.issuer);
    firstMachineGrantAfterKeyRemoval.push(firstGrantAfterKeyRemoval);
    return { humans, machines };
  }

  const observation = await withStack(qualify);
  // Complete the same trial on a second clean database, then fail on purpose.
  // The stack checks for leaked resources in its cleanup path before rejection.
  const injected = new Error("Injected issuer lab callback failure");
  await assert.rejects(
    withStack(async (stack) => {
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
        ...(runtime ? { runtime } : {}),
        cleanRuns: 2,
        cleanupAfterSuccessAndInjectedFailure: true,
        firstMachineGrantAfterKeyRemoval,
        ...observation,
      },
      null,
      2,
    ),
  );
}

async function runInContainer() {
  const controller = new AbortController();
  const cancel = () => {
    if (controller.signal.aborted) return;
    controller.abort();
    // Let the fixture stop its children, even if a probe no longer responds.
    setTimeout(() => process.exit(1), 20_000).unref();
  };
  const deadline = setTimeout(cancel, 8 * 60_000);
  process.on("SIGTERM", cancel);
  process.on("SIGINT", cancel);
  try {
    await probe(
      (callback) => withProcessIssuer(callback, { signal: controller.signal }),
      "single-container",
    );
  } catch {
    // Neither the subprocess streams nor raw HTTP failures are safe for hosted logs.
    console.error(
      controller.signal.aborted
        ? "Issuer lab: single-container qualification interrupted or timed out"
        : "Issuer lab: single-container qualification failed",
    );
    process.exitCode = 1;
  } finally {
    clearTimeout(deadline);
    process.off("SIGTERM", cancel);
    process.off("SIGINT", cancel);
  }
}

const args = process.argv.slice(2);
if (args.length === 1 && args[0] === "--process") {
  await runInContainer();
} else {
  assert.equal(args.length, 0, "Usage: node tests/issuer/probe.mjs [--process]");
  await probe(withIssuer);
}
