import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { JSDOM } from "jsdom";
import redirects from "../redirects.json" with { type: "json" };

const source = new URL("../content/guides/", import.meta.url);
const output = new URL("../public/", import.meta.url);
const read = (name) => readFile(new URL(name, output), "utf8");
const slugs = (await readdir(source, { recursive: true }))
  .filter((path) => path.endsWith(".md"))
  .map((path) => path.slice(0, -3))
  .sort();
const routes = slugs.map((slug) => "/" + slug.replace(/\/index$/, "/"));
const index = JSON.parse(await read("static/contentIndex.json"));
assert.deepEqual(Object.keys(index).sort(), slugs, "Only SDK guides should appear in search");

for (const [slug, entry] of Object.entries(index)) {
  assert.doesNotMatch(
    entry.content,
    /\b(?:sequenceDiagram|flowchart (?:LR|TD|TB))\b/,
    `Diagram source in search for ${slug}`,
  );
}

const html = (await readdir(output, { recursive: true })).filter((path) => path.endsWith(".html"));
const expected = [...slugs, ...Object.keys(redirects), "404"].map((slug) => slug + ".html");
// Vite adds the homepage after Quartz finishes.
assert.deepEqual(html.filter((file) => file !== "index.html").sort(), expected.sort());

const xmlPaths = async (file, selector) => {
  const dom = new JSDOM(await read(file), { contentType: "text/xml" });
  const paths = [...dom.window.document.querySelectorAll(selector)].map(
    (link) => new URL(link.textContent).pathname,
  );
  dom.window.close();
  return paths;
};
assert.deepEqual((await xmlPaths("sitemap.xml", "loc")).sort(), [...routes].sort());
for (const path of await xmlPaths("index.xml", "item > link")) {
  assert(routes.includes(path), `Unexpected feed entry ${path}`);
}

const pages = new Map();
for (const [i, slug] of slugs.entries()) {
  const dom = new JSDOM(await read(slug + ".html"), { url: "https://docs.example" + routes[i] });
  const { document } = dom.window;
  const links = [...document.querySelectorAll("article a[href]")].map((a) => new URL(a.href));
  pages.set(routes[i], {
    links: links.filter((link) => link.origin === document.location.origin),
    ids: new Set([...document.querySelectorAll("[id]")].map((element) => element.id)),
  });
  dom.window.close();
}

function checkTarget({ pathname, hash }, from) {
  const page = pages.get(pathname);
  assert(page, `${from} links to missing guide ${pathname}`);
  if (hash) {
    assert(
      page.ids.has(decodeURIComponent(hash.slice(1))),
      `${from} links to missing ${pathname}${hash}`,
    );
  }
}

const reached = new Set(["/documentation"]);
for (const from of reached) {
  for (const target of pages.get(from).links) {
    checkTarget(target, from);
    reached.add(target.pathname);
  }
}
assert.deepEqual(
  [...reached].sort(),
  [...routes].sort(),
  "Every guide must be reachable from Get started",
);

for (const [from, sections] of Object.entries(redirects)) {
  assert(sections[""], `Missing fallback for ${from}`);
  for (const path of Object.values(sections)) {
    assert.match(path, /^\/[^/]/);
    checkTarget(new URL(path, "https://docs.example"), from);
  }
}
console.log(
  `Checked ${pages.size} guides and ${Object.keys(redirects).length} legacy routes, including search, sitemap and links`,
);
