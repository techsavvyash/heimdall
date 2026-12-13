import { readdir, readFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseSync } from "oxc-parser";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const SOURCE_EXTENSIONS = new Set([".cjs", ".js", ".jsx", ".mjs", ".cts", ".mts", ".ts", ".tsx"]);
const WALK_IGNORES = new Set([".git", "dist", "node_modules"]);

function isWithin(parent, child) {
  const path = relative(parent, child);
  return path === "" || (!path.startsWith(`..${sep}`) && path !== "..");
}

async function walk(directory) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.isDirectory() && WALK_IGNORES.has(entry.name)) continue;
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await walk(path)));
    else if (
      entry.isFile() &&
      SOURCE_EXTENSIONS.has(path.slice(path.lastIndexOf(".")).toLowerCase())
    ) {
      files.push(path);
    }
  }
  return files;
}

function getImportSpecifiers(filePath, source) {
  const parsed = parseSync(filePath, source, { sourceType: "unambiguous" });
  const errors = parsed.errors.filter((error) => error.severity === "Error");
  if (errors.length > 0) {
    throw new Error(
      `Cannot enforce import boundaries for ${filePath}; source parsing failed:\n${errors
        .map((error) => error.codeframe ?? error.message)
        .join("\n")}`,
    );
  }
  const specifiers = [];
  function record(literal) {
    if (typeof literal?.value === "string") specifiers.push(literal.value);
    if (literal?.type === "TemplateLiteral" && literal.expressions.length === 0)
      specifiers.push(literal.quasis[0].value.cooked);
  }
  const visit = (node) => {
    if (!node || typeof node !== "object") return;
    switch (node.type) {
      case "ImportDeclaration":
      case "ExportNamedDeclaration":
      case "ExportAllDeclaration":
      case "ImportExpression":
      case "TSImportType":
        record(node.source);
        break;
      case "TSExternalModuleReference":
        record(node.expression);
        break;
      case "CallExpression":
        if (node.callee?.type === "Identifier" && node.callee.name === "require")
          record(node.arguments[0]);
        break;
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach(visit);
      else if (value && typeof value === "object") visit(value);
    }
  };
  visit(parsed.program);
  return specifiers;
}

function packageSubpath(specifier, packageName) {
  if (specifier === packageName) return ".";
  if (specifier.startsWith(`${packageName}/`)) return `.${specifier.slice(packageName.length)}`;
  return undefined;
}

function getExportedSubpaths(exportsField) {
  if (exportsField === undefined) return new Set(["."]);
  if (typeof exportsField === "string" || Array.isArray(exportsField)) return new Set(["."]);
  if (Object.keys(exportsField).some((key) => key.startsWith("."))) {
    return new Set(
      Object.keys(exportsField).filter((key) => !key.includes("*") && exportsField[key] !== null),
    );
  }
  return new Set(["."]);
}

/** Check workspace imports against the TypeScript SDK's declared package boundary. */
export async function findBoundaryViolations(rootDirectory) {
  const root = resolve(rootDirectory);
  const sdkRoot = resolve(root, "sdk/typescript");
  const sdkSource = resolve(sdkRoot, "src");
  const examplesRoot = resolve(root, "examples");
  const testsRoot = resolve(root, "tests");
  const sdkPackage = JSON.parse(await readFile(resolve(sdkRoot, "package.json"), "utf8"));
  const exportedSubpaths = getExportedSubpaths(sdkPackage.exports);
  const publicFiles = new Set();
  const collectExports = (entry) => {
    if (typeof entry === "string") publicFiles.add(resolve(sdkRoot, entry));
    else if (entry) Object.values(entry).forEach(collectExports);
  };
  collectExports(sdkPackage.exports);
  const files = [];
  for (const directory of [sdkRoot, resolve(root, "scripts"), testsRoot, examplesRoot]) {
    try {
      files.push(...(await walk(directory)));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  const violations = [];

  for (const importer of files) {
    const source = await readFile(importer, "utf8");
    for (const specifier of getImportSpecifiers(importer, source)) {
      const subpath = packageSubpath(specifier, sdkPackage.name);
      if (subpath && !isWithin(sdkRoot, importer) && !exportedSubpaths.has(subpath)) {
        violations.push({
          file: relative(root, importer),
          specifier,
          reason: `SDK subpath is not declared in package exports (${subpath})`,
        });
      }

      if (!specifier.startsWith(".") && !isAbsolute(specifier) && !specifier.startsWith("file:"))
        continue;
      const target = specifier.startsWith("file:")
        ? fileURLToPath(specifier)
        : resolve(dirname(importer), specifier);
      // Integration runners can load exact built entry points and SDK test
      // fixtures. Product code must use a declared package import.
      if (
        !isWithin(sdkRoot, importer) &&
        isWithin(sdkRoot, target) &&
        !(
          isWithin(testsRoot, importer) &&
          (publicFiles.has(target) || isWithin(resolve(sdkRoot, "test/fixtures"), target))
        )
      ) {
        violations.push({
          file: relative(root, importer),
          specifier,
          reason: "workspace consumers must import the SDK through its public package exports",
        });
      }
      if (
        isWithin(sdkRoot, importer) &&
        (isWithin(examplesRoot, target) ||
          isWithin(testsRoot, target) ||
          (isWithin(sdkSource, importer) && !isWithin(sdkSource, target)))
      ) {
        violations.push({
          file: relative(root, importer),
          specifier,
          reason:
            "the SDK package cannot depend on examples, tests or files outside the SDK source",
        });
      }
    }
  }

  return violations;
}

async function main() {
  const root = resolve(process.argv[2] ?? resolve(dirname(SCRIPT_PATH), ".."));
  const violations = await findBoundaryViolations(root);
  if (violations.length > 0) {
    for (const violation of violations) {
      process.stderr.write(`${violation.file}: ${violation.specifier}: ${violation.reason}\n`);
    }
    process.stderr.write(`Found ${violations.length} SDK import boundary violation(s).\n`);
    process.exitCode = 1;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await main();
