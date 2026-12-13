import assert from "node:assert/strict";
import { chromium } from "playwright";

const base = new URL(process.argv[2] ?? "http://localhost:8080/");
const browser = await chromium.launch();
try {
  for (const width of [1280, 390]) {
    for (const path of ["documentation", "guides/v06-migration#typescript"]) {
      // A previous visit saves an explorer offset, hiding first-visit scroll bugs.
      const page = await browser.newPage({ viewport: { width, height: 850 } });
      const url = new URL(path, base);
      const response = await page.goto(url.href);
      assert.equal(response?.status(), 200);
      await page.locator(".explorer-content .active").first().waitFor({ state: "attached" });
      await page.waitForLoadState("networkidle");
      assert.equal(page.url(), url.href);
      const target = url.hash || "h1";
      const heading = await page.locator(target).first().boundingBox();
      assert(
        heading && heading.y >= 0 && heading.y + heading.height <= 850,
        `Opening ${path} at ${width}px moved ${target} outside the viewport`,
      );
      if (target === "h1") {
        assert.equal(await page.evaluate(() => globalThis.scrollY), 0);
      }
      console.log(`Verified ${path} at ${width}px`);
      await page.close();
    }
  }
} finally {
  await browser.close();
}
