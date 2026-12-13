import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { join } from "node:path";
import { chromium } from "playwright";
import { demoOrigin as origin } from "../../examples/ledger/documents/client.mjs";
import { setReader } from "../../examples/ledger/documents/seed-workspace.mjs";

function serve({ path }, sdk, temp, run) {
  const command =
    sdk === "go"
      ? [join(temp, "documents"), path]
      : [process.execPath, "examples/ledger/documents/server.mjs", path];
  return foreground(command, 0, run);
}

// Verify the developer commands themselves. A direct binary test alone
// misses mistakes in working directories, arguments or signal handling.
export async function verifyLaunchers(mark) {
  for (const sdk of ["ts", "go"]) {
    mark(sdk + " foreground command");
    await foreground(
      [process.execPath, "examples/ledger/documents/launcher.mjs", sdk],
      143,
      async () => {
        const res = await fetch(origin + "/documents", {
          signal: AbortSignal.timeout(7000),
          redirect: "manual",
        });
        await res.body?.cancel();
        assert.equal(res.status, 401);
      },
    );
    await assert.rejects(
      fetch(origin + "/documents", { signal: AbortSignal.timeout(3000) }),
      (error) => error.cause?.code === "ECONNREFUSED",
    );
  }
}

// Only a known readiness marker is read. Never log a child process's raw
// stdout, stderr, provider response, page bodies, or browser state.
async function foreground([bin, ...args], expectedExit, run) {
  const child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
  const exit = once(child, "exit");
  let timer;
  try {
    await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error("Startup timeout")), 60000);
      const read = (chunk) => {
        if (chunk.toString().includes("Documents is ready at " + origin)) resolve();
      };
      child.stdout.on("data", read);
      child.stderr.on("data", read);
      child.once("error", reject);
      child.once("exit", () => reject(new Error("Backend unavailable")));
    });
    return await run(child.pid);
  } finally {
    clearTimeout(timer);
    child.kill("SIGTERM");
    const force = setTimeout(() => child.kill("SIGKILL"), 12000);
    try {
      const [code] = await exit;
      assert.equal(code, expectedExit);
    } finally {
      clearTimeout(force);
    }
  }
}

const session = "heimdall_documents";

async function open(browser, cookies) {
  const context = await browser.newContext({ baseURL: origin, serviceWorkers: "block" });
  context.setDefaultTimeout(20000);
  await context.route("**/*", (r) =>
    new URL(r.request().url()).origin === origin ? r.continue() : r.abort(),
  );
  if (cookies) await context.addCookies(cookies);
  return context.newPage();
}

async function status(page, path, expected) {
  const response = await page.goto(path);
  assert.equal(response.status(), expected);
  assert.equal(response.headers()["cache-control"], "no-store");
  return response;
}

async function submit(page, selector, path, expected) {
  const [response] = await Promise.all([
    page.waitForResponse((res) => res.url() === origin + path && res.request().method() === "POST"),
    page.locator(selector).click(),
  ]);
  assert.equal(response.request().headers().origin, origin);
  assert.equal(response.status(), expected);
}

async function signIn(browser, credentials, workspaceId) {
  const page = await open(browser);
  await status(page, "/documents", 401);
  await page.locator("#identifier").fill(credentials.identifier);
  await page.locator("#password").fill(credentials.password);
  await submit(page, "#login-submit", "/login", 303);
  await page.waitForURL(origin + "/documents");
  await page.locator("#publish-submit").waitFor();
  assert((await page.locator(".workspace").innerText()).includes(workspaceId));
  const cookies = await page.context().cookies();
  assert.equal(cookies.length, 2);
  assert(cookies.every((c) => c.httpOnly && c.sameSite === "Lax" && c.domain === "127.0.0.1"));
  assert.match(cookies.find((c) => c.name === session)?.value ?? "", /^[A-Za-z0-9_-]{43}$/);
  return page;
}

async function signOut(browser, page) {
  const saved = await page.context().cookies();
  await submit(page, "#logout-submit", "/logout", 303);
  await page.waitForURL(origin + "/");
  assert.equal((await page.context().cookies()).length, 0);
  await page.context().close();
  // Replay the original handle in another browser, independently of cookie clearing.
  const replay = await open(browser, saved);
  await status(replay, "/documents", 401);
  await replay.context().close();
}

async function audit(pool, { config, workspaceId }) {
  const { rows } = await pool.query(
    `SELECT e.event, e.event_id, d.event_id AS queued
    FROM heimdall.audit_events e LEFT JOIN heimdall.audit_deliveries d
    USING (product_id, environment, event_id)
    WHERE product_id=$1 AND environment=$2`,
    [config.productId, config.environment],
  );
  return rows
    .map((row) => {
      const event = JSON.parse(Buffer.from(row.event.payload, "base64url"));
      assert(event.eventId === row.event_id && row.event_id === row.queued);
      assert(event.productId === config.productId && event.environment === config.environment);
      return event;
    })
    .filter((e) => e.tenantId === workspaceId);
}

// Read the committed pair through another database connection before any
// subsequent request can generate a matching receipt.
async function decision(pool, settings, actor, action, outcome, call) {
  const before = new Set((await audit(pool, settings)).map((e) => e.eventId));
  await call();
  const events = (await audit(pool, settings)).filter(
    (e) => !before.has(e.eventId) && e.action === action && e.actor?.subject === actor.id,
  );
  const result = events.filter((e) => e.eventType === "heimdall.authorization.completed");
  assert.equal(result.length, 1);
  const [completed] = result;
  assert(!completed.parentDecisionId && completed.decisionId && completed.outcome === outcome);
  assert.equal(completed.actor.clientId, settings.config.clientId);
  assert.equal(
    events.filter(
      (e) =>
        e.eventType === "heimdall.authorization.requested" &&
        e.decisionId === completed.decisionId &&
        e.requestId === completed.requestId,
    ).length,
    1,
  );
  return completed.eventId;
}

async function checks(browser, settings, accounts, pool, mark) {
  const { workspaceId } = settings;
  const receiptIds = [];
  const verify = async (user, action, outcome, call) =>
    receiptIds.push(await decision(pool, settings, user, action, outcome, call));
  mark("reader login");
  const reader = await signIn(browser, accounts.reader, workspaceId);
  mark("workspace selection");
  await status(reader, "/documents?workspaceId=another", 400);
  const bad = await reader.request.post("/publish", {
    headers: { Origin: origin },
    form: { workspaceId: "another" },
  });
  assert.equal(bad.status(), 400);
  const crossSite = await reader.request.post("/publish", {
    headers: { Origin: "https://outside.invalid" },
    form: {},
  });
  assert.equal(crossSite.status(), 403);
  mark("reader allow");
  await verify(accounts.reader, "document.read", "allow", () => status(reader, "/documents", 200));
  mark("reader denial");
  await verify(accounts.reader, "document.publish", "deny", () =>
    submit(reader, "#publish-submit", "/publish", 403),
  );
  assert.equal(await reader.locator("#publish-receipt").count(), 0);
  mark("publisher login");
  const publisher = await signIn(browser, accounts.publisher, workspaceId);
  mark("publisher allow");
  const publish = async () => {
    await verify(accounts.publisher, "document.publish", "allow", () =>
      submit(publisher, "#publish-submit", "/publish", 200),
    );
    assert.match(await publisher.locator("#publish-receipt").innerText(), /^[0-9a-f]{32}$/);
  };
  await publish();
  await status(publisher, "/documents", 200);
  mark("reader removal");
  const removed = await setReader(
    settings,
    pool,
    accounts,
    false,
    "remove-" + randomUUID(),
    AbortSignal.timeout(60000),
  );
  assert.equal(removed.status, "confirmed");
  try {
    mark("first read after removal");
    await verify(accounts.reader, "document.read", "deny", () => status(reader, "/documents", 403));
    mark("unaffected publisher");
    await publish();
  } finally {
    const restored = await setReader(
      settings,
      pool,
      accounts,
      true,
      "restore-" + randomUUID(),
      AbortSignal.timeout(60000),
    );
    assert.equal(restored.status, "confirmed");
  }
  mark("restored reader");
  await verify(accounts.reader, "document.read", "allow", () => status(reader, "/documents", 200));
  mark("signed out");
  await signOut(browser, reader);
  const cookies = await publisher.context().cookies();
  await publisher.context().close();
  return { cookies, receiptIds };
}

export async function exercise({ apps, accounts, pool }, temp, previous, mark) {
  const browser = await chromium.launch({
    env: Object.fromEntries(
      Object.entries(process.env).filter(([k]) =>
        /^(HOME|PATH|TMPDIR|LANG|DISPLAY|XDG_RUNTIME_DIR)$/.test(k),
      ),
    ),
  });
  const observations = [];
  try {
    // Test isolation while all of the foreign sessions are still valid.
    // The next pass must accept each of those same sessions at its own product.
    if (previous) {
      for (const app of apps) {
        const product = app.settings.config.productId;
        for (const sdk of ["ts", "go"]) {
          mark(product + " " + sdk + " cross-product refusal");
          await serve(app, sdk, temp, async () => {
            const other = previous.find((v) => v.product !== product && v.sdk === sdk);
            const foreign = await open(browser, other.cookies);
            await status(foreign, "/documents", 401);
            await foreign.context().close();
          });
        }
      }
    }
    for (const app of apps) {
      const { settings } = app;
      const product = settings.config.productId;
      for (const sdk of ["ts", "go"]) {
        const step = (label) => mark(product + " " + sdk + " " + label);
        step("startup");
        await serve(app, sdk, temp, async (pid) => {
          if (!previous) {
            const result = await checks(browser, settings, accounts, pool, step);
            observations.push({ product, sdk, pid, ...result });
            return;
          }
          const original = previous.find((v) => v.product === product && v.sdk !== sdk);
          step("persisted audit");
          const ids = new Set((await audit(pool, settings)).map((e) => e.eventId));
          assert(original.receiptIds.every((id) => ids.has(id)));
          step("persisted cross-language session");
          const page = await open(browser, original.cookies);
          const receiptId = await decision(
            pool,
            settings,
            accounts.publisher,
            "document.read",
            "allow",
            () => status(page, "/documents", 200),
          );
          await decision(pool, settings, accounts.publisher, "document.publish", "allow", () =>
            submit(page, "#publish-submit", "/publish", 200),
          );
          await page.locator("#publish-receipt").waitFor();
          step("cross-language logout");
          await signOut(browser, page);
          observations.push({ product, sdk, pid, receiptIds: [receiptId] });
        });
      }
    }
  } finally {
    await browser.close();
  }
  assert.equal(observations.length, 4);
  return observations;
}
