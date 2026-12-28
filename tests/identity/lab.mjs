import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes, createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withLab, withDatabase, worker } from "../bindings/lab.mjs";
import { prepareDatabase } from "./database.mjs";
import { identityFixture } from "./fixture.mjs";
import { withGraph } from "./graph.mjs";

export const secret = () => randomBytes(32).toString("base64url");
export const clients = ["browser", "native", "cli"];
export const matrix = [
  ["ts", "ts"],
  ["ts", "go"],
  ["go", "ts"],
  ["go", "go"],
];

export async function withIdentityLab(
  processMode,
  report,
  run,
  {
    enterpriseDirectory = false,
    enterpriseCertificate,
    signal,
    resources = false,
    installed,
    auditBudget,
  } = {},
) {
  const temp = await mkdtemp(join(tmpdir(), "heimdall-identity-"));
  try {
    const paths = installed ?? {
      ts: "sdk/typescript/test/fixtures/identity-worker.mjs",
      go: processMode ? "/app/identity-go" : join(temp, "worker"),
    };
    if (!processMode && !installed)
      execFileSync(
        "go",
        ["build", "-mod=readonly", "-trimpath", "-o", paths.go, "./testdata/identity-worker"],
        { cwd: "sdk/go" },
      );
    return await withLab(
      processMode,
      (stack) =>
        withGraph(
          processMode,
          async (graph) => {
            report("issuer");
            const fixture = await identityFixture(stack, graph);
            report("cutover");
            return withProduct({ stack, graph, paths, report, auditBudget, ...fixture }, run);
          },
          resources,
        ),
      { enterpriseDirectory, enterpriseCertificate, databaseAdmin: processMode, signal },
    );
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

export async function withProduct({ stack, graph, paths, report, auditBudget, ...fixture }, run) {
  const { config } = fixture.options;
  const db = await prepareDatabase(
    stack.databaseAdminURL ?? stack.databaseURL,
    {
      productId: config.productId,
      environment: config.environment,
      manifestVersion: config.manifestVersion,
      modelId: graph.openfga.modelId,
      storeId: graph.openfga.storeId,
      modelHash: graph.expected.modelHash,
    },
    { auditBudget },
  );
  const processes = new Set();
  function openWorker(language, databaseURL) {
    // Give the SDK's 18-second deadline time to return a typed failure.
    const child = worker(language, paths, databaseURL, 21000);
    processes.add(child);
    return {
      language,
      pid: child.pid,
      async close() {
        if (processes.delete(child)) await child.close();
      },
      async call(op, fields = {}, expected, settings = {}) {
        const result = await child.request(settings, { op, ...fields }, expected);
        report("checked");
        return result;
      },
    };
  }
  try {
    return await withDatabase(db.adminURL, (sql) =>
      run({
        stack,
        db,
        sql,
        graph,
        open: (language) => openWorker(language, db.writerURL),
        openWorker,
        paths,
        report,
        ...fixture,
      }),
    );
  } finally {
    try {
      await Promise.all([...processes].map((p) => p.close()));
    } finally {
      await db.close();
    }
  }
}

export async function activate(lab) {
  const { options, open, db } = lab;
  const processes = ["ts", "go"].map(open);
  try {
    for (const p of processes) {
      await p.call("ready", { options, legacy: true });
      await p.call("ready", { options }, "unavailable");
    }
    await db.activate();
    for (const p of processes) {
      await p.call("ready", { options });
      await p.call("ready", { options, legacy: true }, "unavailable");
    }
  } finally {
    await Promise.all(processes.map((p) => p.close()));
  }
}

export async function openPair(lab, pair, run, options = lab.options) {
  const [a, b] = pair.map(lab.open);
  try {
    assert(a.pid && b.pid && a.pid !== b.pid);
    await a.call("init", { options });
    await b.call("init", { options, effect: true });
    return await run(a, b);
  } finally {
    await Promise.all([a.close(), b.close()]);
  }
}

export function attempt(lab, profile = "browser", extra = {}, pkce) {
  const client = lab.options.clients.find((c) => c.profile === profile);
  const verifier = profile !== "browser" ? (pkce?.verifier ?? secret()) : undefined;
  const binding = { clientId: client.clientId, browserBinding: secret() };
  const input = { ...binding, intent: "sign-in", method: "password", ...extra };
  if (verifier)
    input.codeChallenge =
      pkce?.codeChallenge ?? createHash("sha256").update(verifier).digest("base64url");
  return { binding, input, verifier };
}

export async function passwordFlow(
  lab,
  a,
  b,
  { user = lab.users.operator, profile, extra, settings, pkce } = {},
) {
  const { binding, input, verifier } = attempt(lab, profile, extra, pkce);
  const prompt = await a.call("begin", { input }, undefined, settings);
  assert.equal(prompt.step, "password");
  const redirect = await b.call(
    "advance",
    {
      input: {
        ...binding,
        ref: prompt.ref,
        step: "password",
        identifier: user.identifier,
        password: user.password,
      },
    },
    undefined,
    settings,
  );
  assert.equal(redirect.step, "callback");
  return {
    input: {
      ...binding,
      ref: redirect.ref,
      step: "callback",
      callbackUrl: redirect.url,
      ...(verifier ? { verifier } : {}),
    },
  };
}
export async function login(
  lab,
  a,
  b,
  {
    user = lab.users.operator,
    actor = "operator",
    profile = "browser",
    extra,
    settings,
    pkce,
  } = {},
) {
  const finish = await passwordFlow(lab, a, b, { user, profile, extra, settings, pkce });
  const completed = await a.call("advance", finish, undefined, settings);
  assert.equal(completed.kind, "completed");
  const credential = completed.session;
  assert(
    credential.handle?.length === 43 && credential.sessionId && credential.expiresAt > Date.now(),
  );
  const verified = await b.call("authenticate", { actor, credential }, undefined, settings);
  assert(
    verified.subject === user.id &&
      verified.issuer === lab.stack.issuer &&
      verified.clientId === credential.clientId &&
      verified.kind === "human",
    "identity facts",
  );
  return { credential, finish };
}
