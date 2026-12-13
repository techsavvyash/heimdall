import { write } from "./quartz/plugins/emitters/helpers"
import type { QuartzEmitterPluginInstance } from "./quartz/plugins/types"
import type { FullSlug } from "./quartz/util/path"
import redirects from "./redirects.json"

// Only the browser sees the fragment. Route old bookmarks to the split articles
// without adding the old pages to the explorer, sitemap or search index.
export const guideRedirects: QuartzEmitterPluginInstance = {
  name: "GuideRedirects",
  async *emit(ctx) {
    for (const [slug, sections] of Object.entries(redirects)) {
      const target = sections[""]
      const content = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="robots" content="noindex">
  <title>Guide moved · Heimdall Docs</title>
  <link rel="canonical" href="${target}">
  <script>
    const sections = ${JSON.stringify(sections)}
    const heading = location.hash.slice(1)
    location.replace(Object.hasOwn(sections, heading) ? sections[heading] : sections[""] + location.hash)
  </script>
  <noscript><meta http-equiv="refresh" content="0;url=${target}"></noscript>
</head>
<body><a href="${target}">Open the guide</a></body>
</html>`
      yield write({ ctx, slug: slug as FullSlug, ext: ".html", content })
    }
  },
}
