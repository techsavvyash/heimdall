import { readFileSync, statSync } from "node:fs";
import {
  candidatePlan,
  compareResults,
  expand,
  fingerprint,
  validateInventory,
} from "./qualification.mjs";

const root = new URL("../../", import.meta.url);
const readRepositoryFile = (path) => readFileSync(new URL(path, root), "utf8");
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));

function main(args) {
  const inventory = JSON.parse(readRepositoryFile("contracts/requirements/v0.6.json"));
  const matrix = readRepositoryFile("docs/content/review/delivery/scenarios.md");
  const ids = Array.from(matrix.matchAll(/^\| ([IAPO][1-9]\d*) \|/gm), (match) => match[1]);
  validateInventory(inventory, ids);
  for (const { contract } of inventory.scenarios) {
    if (!statSync(new URL(contract, root)).isFile())
      throw new Error("Missing contract " + contract);
  }

  const inventoryDigest = fingerprint(inventory);
  if (args.length === 0) {
    const cases = inventory.scenarios.reduce((count, scenario) => count + scenario.cases.length, 0);
    const baseline = expand(inventory, { sms: false, spiffe: false }).size;
    const optional = expand(inventory, { sms: true, spiffe: true }).size;
    console.log(
      `Inventory valid: ${ids.length} scenarios, ${cases} cases, ${baseline}–${optional} required results. ${inventoryDigest}`,
    );
    return;
  }
  if (args.length === 2 && args[0] === "plan") {
    const candidate = readJson(args[1]);
    console.log(
      JSON.stringify(
        { candidateDigest: fingerprint(candidate), required: candidatePlan(inventory, candidate) },
        null,
        2,
      ),
    );
    return;
  }
  if (args.length === 3 && args[0] === "qualify") {
    const candidate = readJson(args[1]);
    if (candidate?.kind !== "release")
      throw new Error(
        "Release qualification requires a release candidate; synthetic runs cannot qualify",
      );
    const comparison = compareResults(inventory, candidate, readJson(args[2]));
    if (comparison.failures.length) {
      console.error(comparison.failures.join("\n"));
      process.exitCode = 1;
      return;
    }
    console.log(
      `Evidence comparison passed for ${candidate.commit}: ${comparison.required} required results`,
    );
    return;
  }
  throw new Error(
    "Usage: node tests/acceptance/check.mjs [plan <candidate.json> | qualify <candidate.json> <results.json>]",
  );
}

try {
  main(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
