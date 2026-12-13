import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer as http } from "node:http";
import { createServer as https } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { secret } from "../lab.mjs";

const bindingCookie = "__Host-ledger-login";
const fields = {
  password: [
    ["identifier", "Account", "text"],
    ["password", "Password", "password"],
  ],
  registration: [
    ["email", "Email", "email"],
    ["givenName", "Given name", "text"],
    ["familyName", "Family name", "text"],
    ["password", "Password", "password"],
  ],
  verify_email: [
    ["code", "Email verification code", "text"],
    ["password", "Password", "password"],
  ],
  recovery: [["identifier", "Account", "text"]],
  reset_password: [
    ["code", "Password reset code", "text"],
    ["password", "New password", "password"],
  ],
};
const headings = {
  password: "Sign in to the Ledger",
  registration: "Create a Ledger account",
  verify_email: "Verify your email",
  recovery: "Recover your Ledger account",
  reset_password: "Set a new password",
};
const headers = {
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "content-type": "text/html; charset=utf-8",
};

function html(title, body = "") {
  return `<!doctype html><html lang="en"><meta charset="utf-8"><title>${title}</title><main><h1>${title}</h1>${body}</main></html>`;
}

function form({ step, ref }) {
  assert(fields[step] && /^[A-Za-z0-9_-]{43}$/.test(ref), "Invalid product screen challenge");
  return html(
    headings[step],
    `<form method="post" action="/advance">
      <input type="hidden" name="ref" value="${ref}">
      ${fields[step].map(([name, label, type]) => `<label>${label}<input name="${name}" type="${type}" autocomplete="off"></label>`).join("")}
      <button type="submit" name="action" value="continue">Continue</button>
      <button type="submit" name="action" value="cancel" formnovalidate>Cancel</button>
    </form>`,
  );
}

async function readForm(request) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > 4096) throw new Error("Oversized product form");
    chunks.push(chunk);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
}

async function listen(server, port = 0) {
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}

async function tls(path, hostname) {
  const key = join(path, "key.pem");
  const cert = join(path, "cert.pem");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=" + hostname,
      "-addext",
      "subjectAltName=DNS:" + hostname,
      "-keyout",
      key,
      "-out",
      cert,
    ],
    { stdio: "ignore" },
  );
  const certificate = await readFile(cert);
  const spki = new X509Certificate(certificate).publicKey.export({ type: "spki", format: "der" });
  return {
    key: await readFile(key),
    cert: certificate,
    pin: createHash("sha256").update(spki).digest("base64"),
  };
}

// A disposable product UI and callback listeners. Only the browser performs navigation.
export async function withProductBrowser(lab, run) {
  const root = await mkdtemp(join(tmpdir(), "heimdall-product-browser-"));
  const endpoints = Object.fromEntries(
    lab.options.clients.map((client) => [client.profile, new URL(client.redirectUri)]),
  );
  const web = endpoints.browser;
  const origins = new Set(Object.values(endpoints).map((url) => url.origin));
  const servers = [];
  let browser;
  let active;

  function handle(profile) {
    const endpoint = endpoints[profile];
    const product = profile === "browser";
    return async (request, response) => {
      const reply = (status, body, extra) =>
        response
          .writeHead(status, {
            ...headers,
            "content-security-policy": "default-src 'none'; form-action " + [...origins].join(" "),
            ...extra,
          })
          .end(body);
      try {
        assert(active && request.headers.host === endpoint.host, "Unexpected browser request");
        assert(
          request.url?.startsWith("/") && !request.url.startsWith("//"),
          "Invalid request target",
        );
        const url = new URL(request.url, endpoint.origin);
        if (request.method === "GET" && url.pathname === endpoint.pathname) {
          assert(
            active.profile === profile && !active.callback && url.href === active.progress.url,
            "Browser did not deliver the expected one-time callback",
          );
          active.callback = url.href;
          return reply(303, undefined, { location: "/complete" });
        }
        if (request.method === "GET" && url.pathname === "/complete" && active.callback)
          return reply(200, html("Callback delivered"));
        if (product && request.method === "GET" && url.pathname === "/sign-in")
          return reply(200, form(active.progress), {
            "set-cookie":
              bindingCookie + "=" + active.cookie + "; Path=/; Secure; HttpOnly; SameSite=Lax",
          });
        if (product && request.method === "POST" && url.pathname === "/advance") {
          assert(request.headers["sec-fetch-site"] === "same-origin", "Cross-origin product form");
          assert(
            request.headers.cookie === bindingCookie + "=" + active.cookie,
            "Unbound product form",
          );
          assert(
            request.headers["content-type"] === "application/x-www-form-urlencoded",
            "Unexpected product form encoding",
          );
          const body = await readForm(request);
          assert(
            active.pending && body.get("ref") === active.progress.ref,
            "Unexpected browser form",
          );
          const actions = body.getAll("action");
          assert(
            actions.length === 1 && ["cancel", "continue"].includes(actions[0]),
            "Invalid form action",
          );
          const cancel = actions[0] === "cancel";
          const step = active.progress.step;
          const values = Object.fromEntries(
            fields[step].map(([name]) => [name, body.get(name) ?? ""]),
          );
          const input = {
            ...active.binding,
            ref: active.progress.ref,
            ...(cancel ? { step: "cancel" } : { step, ...values }),
          };
          const result = await active.pending(input);
          active.pending = undefined;
          active.result = result;
          if (!result) return reply(403, html("Request refused"));
          if (result.kind === "cancelled") return reply(200, html("Sign-in cancelled"));
          if (result.kind === "recovered") return reply(200, html("Password changed"));
          const oldRef = active.progress.ref;
          active.progress = result;
          assert(result.ref !== oldRef, "Challenge reference was reused");
          if (result.kind === "challenge") return reply(200, form(result));
          assert(
            result.step === "callback" && typeof result.url === "string",
            "Unexpected SDK redirect",
          );
          const target = new URL(result.url);
          const expected = endpoints[active.profile];
          assert(
            target.origin === expected.origin &&
              target.pathname === expected.pathname &&
              target.searchParams.getAll("code").length === 1 &&
              target.searchParams.getAll("state").length === 1,
            "Invalid callback from the issuer",
          );
          return reply(303, undefined, { location: result.url });
        }
        return reply(404, html("Page unavailable"));
      } catch (error) {
        if (active) active.error = error;
        return reply(500, html("Test product failure"));
      }
    };
  }

  try {
    assert(web.protocol === "https:" && web.hostname === "web.example.invalid");
    const identity = await tls(root, web.hostname);
    assert.equal(origins.size, lab.options.clients.length, "Registered callback origins overlap");
    const product = https(identity, handle("browser"));
    servers.push(product);
    const port = await listen(product);
    for (const profile of ["native", "cli"]) {
      const url = endpoints[profile];
      assert(url.protocol === "http:" && url.hostname === "127.0.0.1" && url.port);
      const callback = http(handle(profile));
      servers.push(callback);
      await listen(callback, Number(url.port));
    }
    browser = await chromium.launch({
      env: Object.fromEntries(
        Object.entries(process.env).filter(([name]) =>
          /^(HOME|PATH|TMPDIR|LANG|DISPLAY|XDG_RUNTIME_DIR)$/.test(name),
        ),
      ),
      args: [
        "--no-proxy-server",
        "--host-resolver-rules=MAP " + web.hostname + ":443 127.0.0.1:" + port,
        "--ignore-certificate-errors-spki-list=" + identity.pin,
      ],
    });
    await run({
      origin: web.origin,
      root,
      async screen(profile, progress, binding, exercise) {
        assert(!active, "Product screens must drive one isolated context at a time");
        const context = await browser.newContext({ serviceWorkers: "block" });
        try {
          active = { profile, progress, binding, cookie: secret() };
          const page = await context.newPage();
          page.setDefaultTimeout(12000);
          const traffic = [];
          await page.route("**/*", (route) => {
            const request = route.request();
            if (!origins.has(new URL(request.url()).origin)) return route.abort();
            traffic.push(
              request.url(),
              request.postData() ?? "",
              JSON.stringify(request.headers()),
            );
            return route.continue();
          });
          const initial = await page.goto(web.origin + "/sign-in");
          if (active.error) throw active.error;
          assert.equal(initial?.status(), 200, "Product login did not render");
          const cookies = await context.cookies(web.origin);
          assert(
            cookies.length === 1 &&
              cookies[0].name === bindingCookie &&
              cookies[0].httpOnly &&
              cookies[0].secure &&
              cookies[0].sameSite === "Lax",
            "Product login is missing its protected browser binding",
          );
          return await exercise({
            page,
            async submit(worker, values, { cancel, expected, settings } = {}) {
              for (const [label, value] of Object.entries(values))
                await page.getByLabel(label, { exact: true }).fill(value);
              active.result = undefined;
              active.pending = (input) => worker.call("advance", { input }, expected, settings);
              await page.getByRole("button", { name: cancel ? "Cancel" : "Continue" }).click();
              await page.waitForLoadState("domcontentloaded");
              if (active.error) throw active.error;
              assert(!active.pending, "Browser did not submit the product form");
              if (active.result?.step === "callback") {
                await page.waitForURL((url) => url.pathname === "/complete");
                assert(active.callback, "Browser did not reach the registered callback");
                assert(
                  page.url() === endpoints[profile].origin + "/complete",
                  "Browser retained callback parameters",
                );
                assert.equal(await page.locator("h1").textContent(), "Callback delivered");
                return { progress: active.result, callback: active.callback };
              }
              return active.result;
            },
            async assertPrivate(value) {
              const storage = await page.evaluate(() =>
                JSON.stringify([
                  Object.entries(localStorage),
                  Object.entries(sessionStorage),
                  document.cookie,
                ]),
              );
              assert(
                ![...traffic, await page.content(), storage].some((part) => part.includes(value)),
                "Device or provider secret reached browser traffic or storage",
              );
              assert.equal(
                storage,
                '[[],[],""]',
                "The browser persisted data accessible to scripts",
              );
            },
          });
        } finally {
          active = undefined;
          await context.close();
        }
      },
    });
  } finally {
    try {
      await browser?.close();
    } finally {
      await Promise.all(
        servers.map((server) => {
          server.closeAllConnections();
          return new Promise((resolve) => server.close(resolve));
        }),
      );
      await rm(root, { recursive: true, force: true });
    }
  }
}
