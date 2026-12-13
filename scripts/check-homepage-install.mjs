import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { chromium } from "playwright";

const { name, version } = JSON.parse(
  readFileSync(new URL("../sdk/typescript/package.json", import.meta.url), "utf8"),
);
const site = new URL(process.argv[2] ?? "http://localhost:5173/");
const npm = `npm install ${name}@${version}`;
const go = `go get github.com/techsavvyash/heimdall/sdk/go@v${version}`;
const browser = await chromium.launch();
try {
  for (const width of [1280, 390]) {
    const page = await browser.newPage({ viewport: { width, height: 850 } });
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"], {
      origin: site.origin,
    });
    const response = await page.goto(site.href);
    assert.equal(response?.status(), 200);
    const panel = page.getByRole("group", { name: `Install the v${version} SDK` });
    await panel.waitFor();
    const nav = page.getByRole("navigation", { name: "Main" });
    assert.equal(await nav.locator('a[href$="/agents/"]').count(), 0);
    const paths = await page
      .locator("a")
      .evaluateAll((links) => links.map((link) => new URL(link.href).pathname));
    for (const path of [
      "/documentation",
      "/demo",
      "/identity/sso",
      "/agents/delegation",
      "/operations/audit",
      "/operations/releases",
    ]) {
      assert(paths.includes(path), `Missing homepage link to ${path}`);
    }
    const copy = panel.getByRole("button", { name: "Copy install command" });
    const registry = panel.getByRole("link", { name: /View on npm/ });
    const tarball = panel.getByRole("link", { name: "Download tarball" });

    async function checkCommand(expected) {
      assert.equal(await panel.locator("code").textContent(), expected);
      await copy.click();
      await panel.getByText("Copied!", { exact: true }).waitFor();
      assert.equal(await page.evaluate(() => navigator.clipboard.readText()), expected);
    }

    await checkCommand(npm);
    assert.equal(
      await registry.getAttribute("href"),
      `https://www.npmjs.com/package/${name}/v/${version}`,
    );
    assert.equal(
      await tarball.getAttribute("href"),
      `https://github.com/techsavvyash/heimdall/releases/download/sdk/go/v${version}/techsavvyash-heimdall-sdk-${version}.tgz`,
    );
    await panel.getByRole("button", { name: /Go$/ }).click();
    await checkCommand(go);
    assert.equal(await registry.count(), 0);
    assert.equal(await tarball.count(), 0);
    await panel.getByRole("button", { name: /TypeScript$/ }).click();
    await checkCommand(npm);
    console.log(`Verified TypeScript and Go install commands at ${width}px`);
    await page.close();
  }
} finally {
  await browser.close();
}
