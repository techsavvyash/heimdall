import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(import.meta.resolve("@changesets/cli/bin.js"));
const args = process.argv.slice(2);
const run = () => execFileSync(process.execPath, [cli, ...args], { stdio: "inherit" });
const sdkVersion = () => JSON.parse(readFileSync("sdk/typescript/package.json", "utf8")).version;

// Changesets owns the npm version and the shared changelog. Check every
// mirrored value before consuming notes so a drifted checkout is left intact.
function version() {
  const previous = sdkVersion();
  const mirrors = [
    ["sdk/typescript/src/internal/version.ts", (v) => `export const sdkVersion = "${v}";`],
    ["sdk/go/internal/contract/version.go", (v) => `const SDKVersion = "${v}"`],
    ["contracts/requirements/v0.6.json", (v) => `  "version": "${v}",`],
    ["packages/homepage/src/main.jsx", (v) => `const sdkVersion = "${v}";`],
  ].map(([file, line]) => {
    const source = readFileSync(file, "utf8");
    const parts = source.split(line(previous));
    assert.equal(parts.length, 2, `Expected one version matching ${previous} in ${file}`);
    return (next) => writeFileSync(file, parts.join(line(next)));
  });

  run();
  const next = sdkVersion();
  if (next !== previous) {
    for (const update of mirrors) update(next);
    console.log(`Prepared both Heimdall SDKs at ${next}. Review the changes before qualification.`);
  }
}

if (args[0] === "version" && !args.includes("--help") && !args.includes("-h")) version();
else run();
