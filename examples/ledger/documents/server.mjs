import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { Pool } from "pg";
import { HeimdallError } from "@techsavvyash/heimdall-sdk";
import { createDemoClient, demoHost, demoOrigin, readDemoSettings } from "./client.mjs";
import { page } from "./page.mjs";

const sessionCookie = "heimdall_documents";
const flowCookie = "heimdall_documents_flow";
const logoutCookie = "heimdall_documents_logout";
const familyId = /^[0-9a-f]{32}(?![\s\S])/;
const opaque = /^[A-Za-z0-9_-]{43}(?![\s\S])/;
const maxFormBytes = 8192;

const headers = {
  "Cache-Control": "no-store",
  "Content-Security-Policy":
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  // Keep Origin on form POSTs while keeping callback queries out of referrers.
  "Referrer-Policy": "strict-origin",
  "X-Content-Type-Options": "nosniff",
};

class RequestError extends Error {
  constructor(status) {
    super("Invalid Documents request");
    this.status = status;
  }
}

function cookie(req, name) {
  const matching = (req.headers.cookie ?? "")
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.startsWith(name + "="));
  return matching.length === 1 ? matching[0].slice(name.length + 1) : "";
}

function setCookie(name, value, path, maxAge) {
  return `${name}=${value}; Path=${path}; Max-Age=${maxAge}; HttpOnly; SameSite=Lax`;
}

function redirect(res, location, cookies) {
  res.writeHead(303, { ...headers, Location: location, "Set-Cookie": cookies });
  res.end();
}

function show(res, status, workspace, options, cookies = []) {
  res.writeHead(status, {
    ...headers,
    "Content-Type": "text/html; charset=utf-8",
    "Set-Cookie": cookies,
  });
  res.end(page(workspace, options));
}

function checkWorkspace(values, workspace) {
  if (values.getAll("workspaceId").some((id) => id !== workspace)) throw new RequestError(400);
}

async function form(req) {
  if (!req.headers["transfer-encoding"] && Number(req.headers["content-length"] ?? 0) === 0)
    return new URLSearchParams();

  if (req.headers["content-type"]?.split(";")[0]?.trim() !== "application/x-www-form-urlencoded")
    throw new RequestError(415);
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > maxFormBytes) {
      req.resume();
      throw new RequestError(413);
    }
    chunks.push(chunk);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
}

function session(req, clientId) {
  const handle = cookie(req, sessionCookie);
  if (!opaque.test(handle)) throw new HeimdallError("unauthenticated");
  return { clientId, handle };
}

function callbackLocation(value) {
  const url = new URL(value);
  if (
    url.origin !== demoOrigin ||
    url.pathname !== "/callback" ||
    url.username ||
    url.password ||
    url.hash
  )
    throw new HeimdallError("unavailable");
  return url.pathname + url.search;
}

function resultPage(error) {
  if (error instanceof RequestError)
    return [error.status, { message: "Check the request and try again.", view: "sign-in" }];
  if (error instanceof HeimdallError) {
    if (error.code === "unauthenticated")
      return [
        401,
        { message: "Sign in with your workspace account to continue.", view: "sign-in" },
      ];
    if (error.code === "forbidden")
      return [
        403,
        { message: "Your account does not have access to this action.", view: "denied" },
      ];
    if (error.code === "invalid_argument")
      return [400, { message: "Check the request and try again.", view: "sign-in" }];
  }
  return [
    503,
    { message: "Documents is temporarily unavailable. Try again shortly.", view: "sign-in" },
  ];
}

async function start(settings) {
  const {
    workspaceId: workspace,
    config: { clientId },
  } = settings;
  const { productId, environment } = settings.config;
  const storageKey = Buffer.from(settings.key, "base64");
  const pool = new Pool({ connectionString: settings.databaseUrl, connectionTimeoutMillis: 5000 });
  pool.on("error", () => console.error("Documents database connection unavailable"));
  let auth;
  let renewAt = 0;
  let renewing;
  async function runtime() {
    if (auth && Date.now() < renewAt) return auth;
    if (!renewing) {
      const started = Date.now();
      // The SDK captures the short-lived Login credential when constructed.
      renewing = createDemoClient(settings, pool)
        .then((client) => {
          auth = client;
          renewAt = started + 120_000;
          return client;
        })
        .finally(() => {
          renewing = undefined;
        });
    }
    return renewing;
  }

  const clearFlow = setCookie(flowCookie, "", "/callback", 0);
  const clearSession = [
    setCookie(sessionCookie, "", "/", 0),
    setCookie(logoutCookie, "", "/logout", 0),
  ];

  function logoutTag(handle, sessionId) {
    return createHmac("sha256", storageKey)
      .update(
        ["documents-sign-out-v1", productId, environment, clientId, handle, sessionId].join("\0"),
      )
      .digest("base64url");
  }

  function logoutTarget(req, handle) {
    const [sessionId, tag, extra] = cookie(req, logoutCookie).split(".");
    if (
      extra !== undefined ||
      !familyId.test(sessionId ?? "") ||
      !opaque.test(tag ?? "") ||
      !timingSafeEqual(Buffer.from(tag), Buffer.from(logoutTag(handle, sessionId)))
    )
      throw new RequestError(400);
    return sessionId;
  }

  async function handle(req, res) {
    const lifetime = new AbortController();
    res.once("close", () => lifetime.abort());
    const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(30_000)]);
    const call = { signal };
    let path;
    try {
      if (req.headers.host !== demoHost || !req.url?.startsWith("/") || req.url.startsWith("//"))
        throw new RequestError(400);
      const url = new URL(req.url, demoOrigin);
      if (url.origin !== demoOrigin || url.hash || url.pathname !== req.url.split("?")[0])
        throw new RequestError(400);
      path = url.pathname;
      const route = req.method + " " + path;
      checkWorkspace(url.searchParams, workspace);
      if (req.method !== "GET" && req.headers.origin !== demoOrigin) throw new RequestError(403);
      if (route === "GET /") return show(res, 200, workspace, { view: "sign-in" });
      if (
        ![
          "POST /login",
          "GET /callback",
          "GET /documents",
          "POST /publish",
          "POST /logout",
        ].includes(route)
      )
        throw new RequestError(404);

      const values = req.method === "POST" ? await form(req) : undefined;
      if (values) checkWorkspace(values, workspace);
      signal.throwIfAborted();

      if (route === "POST /login") {
        const identifier = values.getAll("identifier");
        const password = values.getAll("password");
        if (identifier.length !== 1 || !identifier[0] || password.length !== 1 || !password[0])
          throw new RequestError(400);
        const client = await runtime();
        const browserBinding = randomBytes(32).toString("base64url");
        const binding = { clientId, browserBinding };
        const prompt = await client.signIn.begin(
          { ...binding, intent: "sign-in", method: "password", workspaceId: workspace },
          call,
        );
        if (prompt.kind !== "challenge" || prompt.step !== "password")
          throw new HeimdallError("unavailable");
        const next = await client.signIn.advance(
          {
            ...binding,
            ref: prompt.ref,
            step: "password",
            identifier: identifier[0],
            password: password[0],
          },
          call,
        );
        if (next.kind !== "redirect" || next.step !== "callback" || !opaque.test(next.ref))
          throw new HeimdallError("unavailable");
        const age = Math.max(0, Math.ceil((next.expiresAt - Date.now()) / 1000));
        return redirect(res, callbackLocation(next.url), [
          setCookie(flowCookie, browserBinding + "." + next.ref, "/callback", age),
        ]);
      }

      if (route === "GET /callback") {
        const [browserBinding, ref, extra] = cookie(req, flowCookie).split(".");
        if (extra !== undefined || !opaque.test(browserBinding ?? "") || !opaque.test(ref ?? ""))
          throw new HeimdallError("unauthenticated");
        const client = await runtime();
        const result = await client.signIn.advance(
          {
            clientId,
            browserBinding,
            ref,
            step: "callback",
            callbackUrl: demoOrigin + url.pathname + url.search,
          },
          call,
        );
        if (
          result.kind !== "completed" ||
          !opaque.test(result.session.handle) ||
          !familyId.test(result.session.sessionId)
        )
          throw new HeimdallError("unauthenticated");
        const { sessionId, handle, expiresAt } = result.session;
        const age = Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000));
        return redirect(res, "/documents", [
          clearFlow,
          setCookie(sessionCookie, handle, "/", age),
          setCookie(logoutCookie, sessionId + "." + logoutTag(handle, sessionId), "/logout", age),
        ]);
      }

      const credential = session(req, clientId);
      const client = await runtime();
      const actor = await client.authenticate(credential, {
        signal,
        activity: route !== "POST /logout",
      });
      if (route === "POST /logout") {
        const sessionId = logoutTarget(req, credential.handle);
        await client.sessions.revoke(actor, sessionId, {
          signal,
          idempotencyKey: "documents-logout-" + sessionId,
        });
        return redirect(res, "/", clearSession);
      }

      const tenant = client.tenant(workspace);
      if (route === "GET /documents") {
        await tenant.require(actor, "document.read", call);
        return show(res, 200, workspace);
      }
      await tenant.require(actor, "document.publish", call);
      return show(res, 200, workspace, {
        view: "published",
        message: "Document published.",
        receipt: randomBytes(16).toString("hex"),
      });
    } catch (error) {
      if (res.destroyed) return;
      const [status, options] = resultPage(error);
      if (path === "/logout" && status === 401) return redirect(res, "/", clearSession);
      const cookies = path === "/callback" ? [clearFlow] : [];
      if (status === 401 && (path === "/documents" || path === "/publish"))
        cookies.push(...clearSession);
      return show(res, status, workspace, options, cookies);
    }
  }

  try {
    await runtime();
    const server = createServer({ requestTimeout: 30_000, headersTimeout: 5000 }, (req, res) => {
      void handle(req, res);
    });
    server.on("error", () => {
      console.error("Documents could not listen on its loopback address.");
      process.exitCode = 1;
      void pool.end();
    });
    server.listen(18116, "127.0.0.1", () => console.log("Documents is ready at " + demoOrigin));
    function stop() {
      server.close(() => {
        void pool.end();
      });
    }
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  } catch {
    await pool.end();
    throw new Error("Documents startup unavailable");
  }
}

try {
  if (process.argv.length !== 3) throw new Error("Documents needs one settings file");
  await start(await readDemoSettings(process.argv[2]));
} catch {
  console.error("Documents could not start. Check the private settings file and local services.");
  process.exitCode = 1;
}
