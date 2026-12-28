import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { chromium } from "playwright";

const base = new URL(process.argv[2] ?? "http://localhost:8080/");
const helmet = readFileSync(new URL("../packages/homepage/src/helm.svg", import.meta.url));
const sections = [
  "Get started",
  "Run the demo",
  "SDK setup",
  "Sign-in",
  "Access control",
  "Resource access",
  "AI agents",
  "Operations",
];
const browser = await chromium.launch();
try {
  for (const width of [1280, 390]) {
    for (const [path, destination = path] of [
      ["documentation"],
      ["identity/oauth"],
      ["operations/upgrade#typescript"],
      ["guides/v06-migration#typescript", "operations/upgrade#typescript"],
      ["guides/v06-identity#configure-strict-tenant-sso", "identity/sso"],
    ]) {
      // A previous visit saves an explorer offset, hiding first-visit scroll bugs.
      const page = await browser.newPage({ viewport: { width, height: 850 } });
      const url = new URL(destination, base);
      const response = await page.goto(new URL(path, base).href);
      assert.equal(response?.status(), 200);
      await page.waitForURL(url.href);
      const icon = await page.locator('link[rel~="icon"]').evaluate((link) => link.href);
      const favicon = await page.request.get(icon);
      assert.equal(favicon.status(), 200);
      assert.deepEqual(await favicon.body(), helmet, `Wrong favicon on ${path}`);
      await page.locator(".explorer-content .active").first().waitFor({ state: "attached" });
      await page.waitForLoadState("networkidle");
      const target = url.hash || "h1";
      const heading = await page.locator(target).first().boundingBox();
      assert(
        heading && heading.y >= 0 && heading.y + heading.height <= 850,
        `Opening ${path} at ${width}px moved ${target} outside the viewport`,
      );
      if (target === "h1") assert.equal(await page.evaluate(() => globalThis.scrollY), 0);

      if (path === "identity/oauth") {
        const diagram = page.locator("article code.mermaid svg").first();
        await diagram.waitFor({ state: "visible" });
        assert(
          (await diagram.textContent())?.includes("OAuth client"),
          "Expected a rendered OAuth flow",
        );
        assert(
          await page.evaluate(
            () => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth + 1,
          ),
          "The OAuth guide should fit the viewport",
        );
      }

      if (path === "documentation") {
        const menu = page.locator(
          ".explorer-ul > li > .nav-file-title, .explorer-ul > li > .folder-container .folder-title",
        );
        assert.deepEqual(await menu.allTextContents(), sections);
        const commands = page.locator('article pre[data-language="sh"]');
        assert.equal(await commands.count(), 2);
        assert(
          await commands.evaluateAll((blocks) =>
            blocks.every((el) => el.scrollWidth <= el.clientWidth + 1),
          ),
          "Install commands should wrap on narrow screens",
        );

        await page.locator(".graph-container canvas").waitFor({ state: "visible" });
        const backlinks = page.locator(".backlinks a.internal");
        assert((await backlinks.count()) > 0, "Expected links back to this guide");
        await page.getByRole("button", { name: "Global Graph" }).click();
        const expanded = page.locator(".global-graph-container canvas");
        await expanded.waitFor({ state: "visible" });
        await page.keyboard.press("Escape");
        await expanded.waitFor({ state: "hidden" });
        await page.evaluate(() => globalThis.scrollTo(0, 0));

        if (width === 390) await page.locator(".mobile-explorer").click();
        const folder = page.locator('.folder-container[data-folderpath="sdk/index"]');
        const arrow = folder.locator(".folder-icon");
        const link = folder.locator("a.folder-button");
        const arrowBox = await arrow.boundingBox();
        const linkBox = await link.boundingBox();
        assert(
          arrowBox && linkBox && arrowBox.x < linkBox.x,
          "Expected the folder control on the left",
        );
        await arrow.click();
        await page.locator('a.nav-file-title[href="/sdk/go"]').waitFor({ state: "visible" });
        await page.locator('a.folder-button[href="/sdk/"]').click();
        await page.getByRole("heading", { name: "SDK setup", exact: true }).waitFor();
        if (width === 390) await page.locator(".mobile-explorer").click();
        await page.locator('a.nav-file-title[href="/sdk/go"]').click();
        await page.waitForURL(new URL("sdk/go", base).href);
        await page.getByRole("heading", { name: "Go", exact: true }).waitFor();

        await page.locator(".search-button").click();
        await page.locator(".search-bar").fill("revocation");
        await page
          .locator(".result-card")
          .filter({ hasText: "Sessions and revocation" })
          .first()
          .click();
        await page.waitForURL(new URL("identity/sessions", base).href);
        await page.getByRole("heading", { name: "Sessions and revocation", exact: true }).waitFor();
      }
      console.log(`Verified ${path} at ${width}px`);
      await page.close();
    }
  }
} finally {
  await browser.close();
}
