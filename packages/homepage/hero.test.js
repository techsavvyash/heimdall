import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "vite";

for (const hero of ["portal", "portrait", "combined"]) {
  test(`hero selection: ${hero}`, async (t) => {
    const previous = process.env.VITE_HERO;
    t.after(() => {
      if (previous === undefined) delete process.env.VITE_HERO;
      else process.env.VITE_HERO = previous;
    });
    process.env.VITE_HERO = hero;
    const result = build({ logLevel: "silent", build: { write: false } });
    if (hero === "combined") {
      await assert.rejects(result, /VITE_HERO must be/);
      return;
    }
    const { output } = await result;
    const images = output.filter((asset) => asset.fileName.endsWith(".webp"));
    assert.equal(images.length, 1);
    assert.ok(images[0].fileName.startsWith("assets/" + hero + "-"));
    const css = output.find((asset) => asset.fileName.endsWith(".css"));
    assert.ok(css.source.includes(images[0].fileName));
  });
}
