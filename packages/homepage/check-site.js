import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { preview } from "vite";

// Exercise the combined production output with extensionless guide URLs.
const root = fileURLToPath(new URL("../../", import.meta.url));
const server = await preview({
  root,
  configFile: false,
  appType: "mpa",
  build: { outDir: "docs/public" },
  preview: { host: "127.0.0.1", port: 0 },
});
try {
  const [url] = server.resolvedUrls.local;
  for (const script of ["check-homepage-install", "check-docs-navigation"]) {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ["scripts/" + script + ".mjs", url],
      { cwd: root, timeout: 120_000 },
    );
    process.stdout.write(stdout);
  }
} finally {
  await server.close();
}
