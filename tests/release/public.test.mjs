import assert from "node:assert/strict";
import test from "node:test";
import { sdk, tag } from "./candidate.mjs";
import { packageSource, requireAsset, verifyNpmLock } from "./public.mjs";

test("public release assets must belong to the exact tag and GitHub download path", () => {
  const name = "SHA256SUMS";
  const asset = {
    name,
    state: "uploaded",
    size: 100,
    browser_download_url:
      "https://github.com/techsavvyash/heimdall/releases/download/" +
      encodeURIComponent(tag) +
      "/" +
      name,
  };
  const release = { tag_name: tag, draft: false, prerelease: false, assets: [asset] };
  assert.equal(requireAsset(release, name, 100), asset.browser_download_url);
  assert.throws(() => requireAsset({ ...release, draft: true }, name, 100));
  assert.throws(() => requireAsset({ ...release, assets: [asset, asset] }, name, 100));
  assert.throws(() => requireAsset(release, name, 101));
  assert.throws(() =>
    requireAsset(
      { ...release, assets: [{ ...asset, browser_download_url: "https://example.invalid/" }] },
      name,
      100,
    ),
  );
});

test("the correct npm version cannot substitute an archive with different integrity", () => {
  const resolved =
    "https://registry.npmjs.org/" + sdk.name + "/-/heimdall-sdk-" + sdk.version + ".tgz";
  const integrity = "sha512-candidate";
  const entry = { version: sdk.version, resolved, integrity };
  verifyNpmLock(entry, resolved, integrity);
  assert.throws(
    () => verifyNpmLock({ ...entry, integrity: "sha512-different" }, resolved, integrity),
    /Unexpected installed package integrity/,
  );
  assert.throws(() => verifyNpmLock({ ...entry, link: true }, resolved, integrity));
});

test("GitHub installation must be selected explicitly and preserve the exact archive URL", () => {
  assert.equal(packageSource([]), "npm");
  assert.equal(packageSource(["--github-only"]), "github");
  assert.equal(packageSource(["--github"]), undefined);
  assert.equal(packageSource(["--github-only", "extra"]), undefined);
  const url = `https://github.com/techsavvyash/heimdall/releases/download/${tag}/techsavvyash-heimdall-sdk-${sdk.version}.tgz`;
  const entry = { version: sdk.version, resolved: url, integrity: "sha512-candidate" };
  verifyNpmLock(entry, url, entry.integrity);
  assert.throws(() => verifyNpmLock({ ...entry, resolved: url + ".other" }, url, entry.integrity));
});
