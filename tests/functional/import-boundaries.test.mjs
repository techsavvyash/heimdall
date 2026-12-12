import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { findBoundaryViolations } from "../../scripts/check-import-boundaries.mjs";

async function makeWorkspace(consumerSource, sdkSource = "") {
  const root = await mkdtemp(join(tmpdir(), "heimdall-import-boundary-"));
  const sdk = join(root, "sdk/typescript");
  const consumer = join(root, "examples/ledger/src");
  await mkdir(join(sdk, "src"), { recursive: true });
  await mkdir(consumer, { recursive: true });
  await writeFile(
    join(sdk, "package.json"),
    JSON.stringify({
      name: "@techsavvyash/heimdall-sdk",
      exports: {
        ".": { types: "./dist/index.d.ts", import: "./dist/index.js" },
        "./effect": { types: "./dist/effect.d.ts", import: "./dist/effect.js" },
      },
    }),
  );
  await writeFile(join(consumer, "consumer.mjs"), consumerSource);
  await writeFile(join(sdk, "src/index.ts"), sdkSource);
  return { root, sdk };
}

test("allows root and declared Effect public imports plus private imports inside the SDK", async () => {
  const { root, sdk } = await makeWorkspace(
    [
      'import "@techsavvyash/heimdall-sdk";',
      'await import(\n  "@techsavvyash/heimdall-sdk/effect"\n);',
      '// import "@techsavvyash/heimdall-sdk/internal";',
      'const note = "import \\\"@techsavvyash/heimdall-sdk/internal\\\"";',
    ].join("\n"),
    'import "./internal.ts";\n',
  );
  try {
    await mkdir(join(sdk, "src"), { recursive: true });
    await writeFile(join(sdk, "src/internal.ts"), 'import "./index.ts";\n');
    assert.deepEqual(await findBoundaryViolations(root), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects undeclared package subpaths and direct imports into SDK source", async () => {
  const { root, sdk } = await makeWorkspace(
    [
      'import "@techsavvyash/heimdall-sdk/internal";',
      'import "../../../sdk/typescript/src/index.ts";',
    ].join("\n"),
  );
  try {
    await writeFile(join(sdk, "src/private.ts"), "export {};\n");
    const violations = await findBoundaryViolations(root);
    assert.equal(violations.length, 2);
    assert.match(violations[0].reason, /not declared in package exports/);
    assert.match(violations[1].reason, /public package exports/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("uses the SDK package exports as the public subpath list", async () => {
  const { root, sdk } = await makeWorkspace('import "@techsavvyash/heimdall-sdk/effect";');
  try {
    const packageJson = JSON.parse(await readFile(join(sdk, "package.json"), "utf8"));
    delete packageJson.exports["./effect"];
    await writeFile(join(sdk, "package.json"), JSON.stringify(packageJson));
    assert.equal((await findBoundaryViolations(root)).length, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects SDK imports that reach into workspace examples or external tests", async () => {
  const { root } = await makeWorkspace(
    'import "@techsavvyash/heimdall-sdk";',
    'import "../../../examples/ledger/src/example.ts";\nimport "../../../tests/acceptance/case.mjs";\n',
  );
  try {
    await mkdir(join(root, "tests/acceptance"), { recursive: true });
    await writeFile(join(root, "tests/acceptance/case.mjs"), "export {};\n");
    await writeFile(join(root, "examples/ledger/src/example.ts"), "export {};\n");
    const violations = await findBoundaryViolations(root);
    assert.equal(violations.length, 2);
    assert.ok(violations.every((violation) => /cannot depend/.test(violation.reason)));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("fails closed when an import-bearing source file cannot be parsed", async () => {
  const { root } = await makeWorkspace('import { from "@techsavvyash/heimdall-sdk";');
  try {
    await assert.rejects(findBoundaryViolations(root), /source parsing failed/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("covers fixed template imports, TS import aliases, private chunks and null exports", async () => {
  const { root, sdk } = await makeWorkspace("await import(`@techsavvyash/heimdall-sdk/internal`);");
  try {
    const manifest = JSON.parse(await readFile(join(sdk, "package.json"), "utf8"));
    manifest.exports["./internal"] = null;
    await writeFile(join(sdk, "package.json"), JSON.stringify(manifest));
    await writeFile(
      join(root, "examples/aliases.cts"),
      'import alias = require("@techsavvyash/heimdall-sdk/private");',
    );
    await mkdir(join(root, "tests"));
    await writeFile(
      join(root, "tests/probe.mjs"),
      'import "../sdk/typescript/dist/index.js"; import "../sdk/typescript/dist/private-chunk.js";',
    );
    const errors = await findBoundaryViolations(root);
    assert.deepEqual(errors.map(({ specifier }) => specifier).sort(), [
      "../sdk/typescript/dist/private-chunk.js",
      "@techsavvyash/heimdall-sdk/internal",
      "@techsavvyash/heimdall-sdk/private",
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
