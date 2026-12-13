import assert from "node:assert/strict";
import { chromium } from "playwright";

export async function openRecipient({ origin, issuer, authorize }) {
  const port = process.env.HEIMDALL_FUNCTIONAL_PORT;
  const pin = process.env.HEIMDALL_FUNCTIONAL_CERT_PIN;
  assert.match(origin, /^https:\/\/(ledger|support)\.example\.invalid$/);
  assert.match(issuer, /^https:\/\/localhost:\d+$/);
  assert.match(port, /^\d{1,5}$/);
  assert.match(pin, /^[A-Za-z0-9+/]{43}=$/);
  const browser = await chromium.launch({
    ...(process.env.PLAYWRIGHT_CHANNEL ? { channel: process.env.PLAYWRIGHT_CHANNEL } : {}),
    env: Object.fromEntries(
      Object.entries(process.env).filter(([k]) =>
        /^(HOME|PATH|TMPDIR|LANG|DISPLAY|XDG_RUNTIME_DIR)$/.test(k),
      ),
    ),
    args: [
      "--no-proxy-server",
      "--host-resolver-rules=MAP " + new URL(origin).hostname + ":443 127.0.0.1:" + port,
      "--ignore-certificate-errors-spki-list=" + pin,
    ],
  });
  try {
    const page = await browser.newPage({ serviceWorkers: "block" });
    page.setDefaultTimeout(15000);
    const origins = new Set([origin, issuer]);
    await page.route("**/*", (route) =>
      origins.has(new URL(route.request().url()).origin) ? route.continue() : route.abort(),
    );
    // Drive the real redirect and binding cookie. The test login client submits
    // the already verified fixture session to ZITADEL instead of a hosted form.
    await page.goto(origin + "/auth/start");
    const challenge = new URL(page.url());
    assert.equal(challenge.origin, issuer, "Expected the local issuer login challenge");
    assert(challenge.searchParams.has("authRequest"), "Missing provider request");
    const target = await authorize(challenge, true);
    assert.equal(target.origin, origin);
    const response = await page.goto(target.href);
    assert.equal(response.status(), 200, "Browser session not established");
    assert.equal(new URL(page.url()).pathname, "/workspaces");
    const cookies = await page.context().cookies(origin);
    assert(
      cookies.some((c) => c.name.endsWith("-session") && c.secure && c.httpOnly),
      "Secure session cookie missing",
    );
    return {
      async read(path, collection, id, expectedId) {
        const result = await page.evaluate(async (targetPath) => {
          const response = await fetch(targetPath, { redirect: "error" });
          return { status: response.status, body: await response.json() };
        }, path);
        assert.equal(result.status, 200, "Lost access to the unaffected workspace");
        assert.deepEqual(
          result.body[collection].map((row) => row[id]),
          [expectedId],
          "Tenant content changed",
        );
      },
      async write(path, expected) {
        const result = await page.evaluate(async (targetPath) => {
          const response = await fetch(targetPath, { method: "POST", redirect: "error" });
          return {
            status: response.status,
            code: response.status === 403 ? (await response.json()).code : undefined,
          };
        }, path);
        assert.equal(result.status, expected, "Browser business operation");
        if (expected === 403) assert.equal(result.code, "forbidden");
      },
      close: () => browser.close(),
    };
  } catch (error) {
    await browser.close();
    throw error;
  }
}
