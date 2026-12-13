import { readFile } from "node:fs/promises"
import { write } from "./quartz/plugins/emitters/helpers"
import { loadQuartzConfig, loadQuartzLayout } from "./quartz/plugins/loader/config-loader"
import type { BuildCtx } from "./quartz/util/ctx"
import type { FullSlug } from "./quartz/util/path"

const config = await loadQuartzConfig()

// The homepage has its own layout. Quartz handles the docs and shared static assets.
async function* emitHomepage(ctx: BuildCtx) {
  const content = await readFile("home.html", "utf8")
  yield write({ ctx, slug: "index" as FullSlug, ext: ".html", content })
}

config.plugins.emitters.push({
  name: "Homepage",
  emit: emitHomepage,
  partialEmit: emitHomepage,
  // Let the browser load the standalone homepage when leaving the Quartz SPA.
  externalResources: () => ({
    js: [
      {
        loadTime: "beforeDOMReady",
        contentType: "inline",
        spaPreserve: true,
        script: `
          window.addEventListener("click", (event) => {
            const link = event.target instanceof Element && event.target.closest("a[href]")
            if (link instanceof HTMLAnchorElement && link.origin === location.origin &&
                (link.pathname === "/" || link.pathname === "/index.html")) {
              link.dataset.routerIgnore = ""
            }
          }, { capture: true })
        `,
      },
    ],
  }),
})
export default config
export const layout = await loadQuartzLayout()
