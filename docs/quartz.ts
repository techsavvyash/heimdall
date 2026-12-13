import type { Root } from "hast"
import { SKIP, visit } from "unist-util-visit"
import type { VFile } from "vfile"
import { escapeHTML } from "./quartz/util/escape"
import { guideRedirects } from "./guide-redirects"
import { loadQuartzConfig, loadQuartzLayout } from "./quartz/plugins/loader/config-loader"

const config = await loadQuartzConfig()
config.plugins.emitters.push(guideRedirects)

// Each section has a hand-written introduction and links in reading order.
// Use the regular article renderer instead of appending a date-sorted file list.
const folder = config.plugins.pageTypes?.find((type) => type.name === "FolderPage")
const article = config.plugins.pageTypes?.find((type) => type.name === "ContentPage")
if (folder && article) folder.body = article.body

// Keep diagram source out of search snippets and separate adjacent table cells.
// Preserve code examples so SDK method names remain searchable.
config.plugins.transformers.push({
  name: "GuideSearchText",
  htmlPlugins: () => [
    () => (tree: Root, file: VFile) => {
      const parts: string[] = []
      visit(tree, (node) => {
        if (node.type === "element") {
          const classes = node.properties.className
          if (Array.isArray(classes) && classes.includes("mermaid")) return SKIP
          if (node.tagName === "th" || node.tagName === "td") parts.push(" ")
        }
        if (node.type === "text") parts.push(node.value)
      })
      file.data.text = escapeHTML(parts.join("").replace(/\s+/g, " ").trim())
    },
  ],
})

config.plugins.transformers.push({
  name: "ExplorerInitialScroll",
  externalResources: () => ({
    js: [
      {
        contentType: "inline",
        loadTime: "beforeDOMReady",
        // Explorer restores this offset instead of scrolling its active link and the document.
        script: `
          try {
            if (sessionStorage.getItem("explorerScrollTop") === null) {
              sessionStorage.setItem("explorerScrollTop", "0")
            }
          } catch {
            // Session storage can be unavailable when browser storage is disabled.
          }
        `,
      },
    ],
  }),
})

export default config
export const layout = await loadQuartzLayout()
