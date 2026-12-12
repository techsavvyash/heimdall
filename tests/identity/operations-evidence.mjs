import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const inventory = JSON.parse(
  readFileSync(new URL("../../contracts/requirements/v0.6.json", import.meta.url)),
);
const reference = (value) => {
  assert(typeof value === "string" && value.length > 0);
  return "test-" + createHash("sha256").update(value).digest("hex").slice(0, 32);
};

// Compare the observed operations with the inventory. A passing run cannot
// supply missing observations or substitute a different language pairing.
export function evidence() {
  const records = new Map();
  function observer(lab, scenario, lane) {
    const { productId, environment } = lab.options.config;
    return (name, result) => {
      const requirement = inventory.scenarios
        .find((s) => s.id === scenario)
        .cases.find((c) => c.name === name);
      assert(requirement, "Unknown operational scenario");
      const id = [
        scenario + "." + name,
        requirement.environments[0],
        "standard",
        lane.join("-"),
      ].join("/");
      assert(!records.has(id), "Duplicate operation");
      assert.equal(lane.length, requirement.topology === "pair" ? 2 : 1);
      assert.equal(result.outcome, requirement.expected.outcome);
      const flags = result.observations;
      const observations = Array.isArray(flags)
        ? Object.fromEntries(flags.map((k) => [k, true]))
        : flags;
      assert.deepEqual(
        Object.keys(observations).sort(),
        requirement.expected.observations.toSorted(),
      );
      assert(Object.values(observations).every((v) => v === true));
      assert.equal(result.processes.length, lane.length);
      assert.equal(new Set(result.processes).size, lane.length);
      const processes = result.processes.map((pid, index) => {
        assert(Number.isSafeInteger(pid) && pid > 0);
        return { id: reference("pid-" + pid), sdk: lane[index] };
      });
      const receiptIds = (result.receiptIds ?? []).map(reference);
      if (requirement.expected.observations.includes("durable-receipt")) assert(receiptIds.length);
      records.set(id, {
        id,
        outcome: result.outcome,
        observations,
        processes,
        operationId: reference(result.operationId),
        scope: {
          product: reference(result.productId ?? productId),
          environment: reference(result.environment ?? environment),
          workspace: reference(result.workspace),
        },
        receiptIds,
      });
    };
  }
  return {
    observer,
    finish(path, expected) {
      assert.equal(records.size, expected);
      if (path)
        writeFileSync(path, JSON.stringify({ records: [...records.values()] }) + "\n", {
          flag: "wx",
          mode: 0o600,
        });
      return records.size;
    },
  };
}
