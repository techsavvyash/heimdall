import { defineConfig } from "rolldown";

export default defineConfig({
  input: {
    cli: "src/cli.ts",
    index: "src/index.ts",
    effect: "src/effect.ts",
    "provisioning/index": "src/provisioning/index.ts",
    postgres: "src/postgres.ts",
    testing: "src/testing.ts",
    sessionstoretest: "src/sessionstoretest.ts",
  },
  platform: "node",
  external: /^effect(?:\/|$)/,
  output: {
    dir: "dist",
    format: "esm",
    sourcemap: true,
    cleanDir: true,
  },
});
