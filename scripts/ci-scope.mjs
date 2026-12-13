import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";

// Only opt out of runtime checks when every changed path is a known site input.
// Compare the actual PR merge tree (or the whole push), including deleted paths.
function changedFiles() {
  const { GITHUB_EVENT_NAME: event, BASE_SHA: base } = process.env;
  if (!["pull_request", "push"].includes(event) || !/^[a-f0-9]{40}$/.test(base)) return [];
  const git = (...args) =>
    execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  try {
    git("merge-base", "--is-ancestor", base, "HEAD");
    return git("diff", "--no-renames", "--name-only", "-z", base, "HEAD", "--")
      .split("\0")
      .filter(Boolean);
  } catch {
    console.warn("Cannot verify the base commit. Running all checks.");
    return [];
  }
}

const siteFiles = new Set([
  "README.md",
  "sdk/typescript/CHANGELOG.md",
  "vercel.json",
  "scripts/check-homepage-install.mjs",
  "scripts/check-docs-navigation.mjs",
]);
const files = changedFiles();
const siteOnly =
  files.length > 0 &&
  files.every(
    (file) =>
      siteFiles.has(file) ||
      /^\.changeset\/[^/]+\.md$/.test(file) ||
      file.startsWith("docs/") ||
      file.startsWith("packages/homepage/"),
  );
const sdkGuide = files.includes("docs/content/guides/sdk/effect.md");

console.log(
  siteOnly ? "Site checks" : "Full workspace and integration checks",
  files.length,
  "changed paths",
);
appendFileSync(process.env.GITHUB_OUTPUT, `full=${!siteOnly}\nsdk_guide=${sdkGuide}\n`);
