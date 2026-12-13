import { loadQuartzConfig, loadQuartzLayout } from "./quartz/plugins/loader/config-loader"

const config = await loadQuartzConfig()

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
