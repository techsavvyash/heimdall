import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:https";
import test from "node:test";
import { trustedFixtureFetch, withEnterpriseTLS } from "./tls.mjs";

test("trusts the fixture HTTPS provider only on an explicitly scoped client", async () => {
  await withEnterpriseTLS(async (tls) => {
    const server = createServer(
      {
        key: await readFile(tls.privateKey),
        cert: await readFile(tls.certificate),
      },
      (request, response) => {
        if (request.url === "/redirect") {
          response.writeHead(302, { location: "https://untrusted.example.invalid" }).end();
        } else response.end("fixture");
      },
    );
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const origin = "https://127.0.0.1:" + server.address().port;
    try {
      // Ambient TLS trust is unchanged.
      await assert.rejects(fetch(origin));
      const trusted = trustedFixtureFetch(origin, tls.caBytes);
      assert.equal(await (await trusted(origin)).text(), "fixture");
      assert.equal((await trusted(origin + "/redirect", { redirect: "manual" })).status, 302);
      await assert.rejects(trusted(origin + "/redirect", { redirect: "error" }));
      await assert.rejects(trusted("https://untrusted.example.invalid"));
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
