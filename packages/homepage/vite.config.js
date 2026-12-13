import { fileURLToPath } from "node:url";
import { defineConfig, loadEnv } from "vite";

export default defineConfig(({ mode }) => {
  const { VITE_HERO = "portal" } = loadEnv(mode, import.meta.dirname);
  if (VITE_HERO !== "portal" && VITE_HERO !== "portrait") {
    throw new Error('VITE_HERO must be "portal" or "portrait"');
  }
  return {
    appType: "mpa",
    resolve: {
      alias: { "@hero": fileURLToPath(new URL(`./src/${VITE_HERO}.webp`, import.meta.url)) },
    },
  };
});
