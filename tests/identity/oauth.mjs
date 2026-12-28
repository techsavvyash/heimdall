// Public-consumer test of the OAuth resource boundary. Sign-in, session
// cutoffs, audit, memberships and graph checks use the pinned real services.
// Exercise a real OAuth provider plus a controllable issuer for failure cases.
import assert from "node:assert/strict";
import { withOAuthProvider } from "./oauth-provider.mjs";
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { activate, login, openPair, secret, withIdentityLab } from "./lab.mjs";

const { resource, clientId } = JSON.parse(
  readFileSync(new URL("../../contracts/fixtures/oauth-resource.json", import.meta.url), "utf8"),
);
let stage = "boot";
let calls = 0;
const report = (name) => {
  if (name === "checked") calls++;
  else stage = name;
};
const digest = (value) => createHash("sha256").update(value).digest("hex");
const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");

async function withResourceIssuer(run) {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const authority = {
    secret: secret(),
    inspections: 0,
    unexpected: 0,
    grants: new Map(),
    down: false,
  };
  const header = { kid: "test", alg: "RS256", typ: "at+jwt" };
  const key = { ...publicKey.export({ format: "jwk" }), kid: header.kid, alg: "RS256", use: "sig" };
  const server = createServer(async (req, res) => {
    const send = (body, status = 200) =>
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (req.method === "GET" && req.url === "/jwks" && !req.headers.authorization)
      return send({ keys: [key] });
    if (
      req.method !== "POST" ||
      req.url !== "/introspect" ||
      req.headers.authorization !==
        "Basic " + Buffer.from("api:" + authority.secret).toString("base64")
    ) {
      authority.unexpected++;
      return send({}, 401);
    }
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = new URLSearchParams(raw);
    if (body.get("token_type_hint") !== "access_token") {
      authority.unexpected++;
      return send({}, 400);
    }
    authority.inspections++;
    if (authority.inspections === authority.revokedAt) return send({ active: false });
    if (authority.down) return send({}, 503);
    return send(authority.grants.get(digest(body.get("token"))) ?? { active: false });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  authority.issuer = "http://127.0.0.1:" + server.address().port;
  authority.issue = (format, changes = {}, typ = "at+jwt") => {
    const now = Math.floor(Date.now() / 1000);
    const claims = {
      iss: authority.issuer,
      sub: "external-principal",
      iat: now,
      exp: now + 600,
      aud: resource,
      client_id: clientId,
      jti: randomUUID(),
      scope: "invoice.read invoice.write members.manage",
      ...changes,
    };
    const input = encode({ ...header, typ }) + "." + encode(claims);
    const accessToken =
      format === "jwt"
        ? input + "." + sign("RSA-SHA256", Buffer.from(input), privateKey).toString("base64url")
        : "opaque_" + secret();
    const live = { ...claims, active: true, token_type: "Bearer" };
    authority.grants.set(digest(accessToken), live);
    return { accessToken, live };
  };
  try {
    await run(authority);
    assert.equal(authority.unexpected, 0);
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

// This observation must be revisited on an issuer upgrade. Never accept a
// project-wide token to compensate for a missing resource audience.
async function providerBoundary({ f, controlSession, users }) {
  stage = "ZITADEL resource indicators";
  const start = () => f.authorize(f.native, controlSession, undefined, false, resource);
  const attempt = await start();
  const exchanged = await f.exchange(attempt, f.native);
  assert.equal(exchanged.status, 200);
  const token = exchanged.body.access_token;
  const { payload } = f.verifiedJWT(token, users.operator.id, f.project);
  const live = await f.introspect(token);
  assert(
    live.active &&
      ![payload.aud].flat().includes(resource) &&
      ![live.aud].flat().includes(resource),
  );
  assert.equal((await f.exchange(attempt, f.native)).status, 400);
  assert.equal(
    (await f.exchange({ ...(await start()), verifier: secret() }, f.native)).status,
    400,
  );
}

function configured(lab, as, format) {
  const clients = lab.options.clients;
  const policies = clients.map(({ clientId: id, profile }) => ({
    clientId: id,
    principals: ["human"],
    modes: ["independent"],
    ...(profile === "native"
      ? { permissions: [{ permission: "invoice.read" }, { permission: "invoice.approve" }] }
      : {
          allGranted: true,
          administration: [
            "roles.list",
            "workspace.create",
            "membership.add_member",
            "membership.remove_member",
            "sessions.revoke",
            "sessions.revoke_by_client",
            "sessions.list",
          ],
        }),
  }));
  const sessionClientId = clients.find((c) => c.profile === "native").clientId;
  return {
    ...lab.options,
    oauth: {
      issuer: as.issuer,
      secret: as.secret,
      format,
      resource,
      policies,
      clients: [
        {
          clientId: as.clientId ?? clientId,
          sessionClientId,
          permissions: {
            "invoice.read": "invoice.read",
            "invoice.approve": "invoice.write",
            "members.manage": "members.manage",
          },
        },
      ],
    },
  };
}

function consent(lab, as, session, token, subject, tokenId = "") {
  const { productId, environment, issuer: sessionIssuer } = lab.options.config;
  return {
    oauthGrant: {
      issuer: as.issuer,
      resource,
      clientId: as.clientId ?? clientId,
      subject,
      tokenDigest: digest(token),
      tokenId,
      productId,
      environment,
      sessionClientId: session.clientId,
      sessionIssuer,
    },
    oauthLink: session,
  };
}

async function authorizationCode(lab, as, owner, consumer) {
  stage = "authorization code session";
  await login(lab, consumer, owner, { actor: "owner" });
  const { workspaceId } = await owner.call("create", {
    actor: "owner",
    name: "OAuth " + randomUUID().slice(0, 8),
    key: randomUUID(),
  });
  const { credential } = await login(lab, consumer, owner, {
    actor: "local",
    profile: "native",
    pkce: await consumer.call("pkce"),
  });
  stage = "authorization code and PKCE";
  await as.issue(await consumer.call("pkce"), true);
  const grant = await as.issue(await consumer.call("pkce"));
  const session = {
    clientId: credential.clientId,
    handle: credential.handle,
    subject: lab.users.operator.id,
    workspaceId,
  };
  const link = consent(lab, as, session, grant.token, as.account);
  const input = { actor: "api", input: { resource, accessToken: grant.token } };
  const read = { actor: "api", workspace: workspaceId, permission: "invoice.read" };
  stage = "resource permission";
  await consumer.call("oauth", input, undefined, link);
  await consumer.call("require", read, undefined, link);
  await consumer.call("require", { ...read, permission: "invoice.approve" }, "forbidden", link);
  stage = "authorization server revocation";
  await grant.revoke();
  await consumer.call("require", read, "unauthenticated", link);
  await consumer.call("oauth", input, "unauthenticated", link);
  // The exact same underlying session remains valid for direct use.
  await owner.call("authenticate", { actor: "local", credential });
  await owner.call("require", { ...read, actor: "local" });
}

async function exercise(lab, as, owner, consumer, format, kind) {
  stage = "sign-in";
  const { credential: admin } = await login(lab, consumer, owner, { actor: "owner" });
  const management = async (op, fields) => {
    await owner.call("authenticate", { actor: "owner", credential: admin });
    return owner.call(op, { actor: "owner", key: randomUUID(), ...fields });
  };
  const create = async () =>
    (await management("create", { name: "OAuth " + randomUUID().slice(0, 8) })).workspaceId;
  stage = "memberships";
  const workspace = await create();
  const other = await create();
  const target = lab.users.reader.id;
  const add = () => management("add", { workspace, target, roles: ["approver"] });
  await add();
  await management("add", { workspace: other, target, roles: ["approver"] });

  stage = "native PKCE";
  const pkce = await consumer.call("pkce");
  assert.equal(pkce.codeChallengeMethod, "S256");
  const { credential, finish } = await login(lab, consumer, owner, {
    actor: "reader",
    profile: "native",
    user: lab.users.reader,
    pkce,
  });
  await consumer.call("advance", finish, "unauthenticated");
  const session = {
    clientId: credential.clientId,
    handle: credential.handle,
    subject: target,
    workspaceId: workspace,
  };
  const grant = (token) =>
    consent(lab, as, session, token.accessToken, token.live.sub, token.live.jti);
  const issued = as.issue(format);
  const linked = grant(issued);
  const authenticate = (token = issued, settings = linked, error, expected = resource) =>
    consumer.call(
      "oauth",
      { actor: "resource", input: { resource: expected, accessToken: token.accessToken } },
      error,
      settings,
    );
  const requireGrant = (expected, settings = linked, overrides = {}) =>
    consumer.call(
      "require",
      { actor: "resource", workspace, permission: "invoice.read", ...overrides },
      expected,
      settings,
    );

  stage = "resource admission";
  const before = as.inspections;
  const proof = await authenticate();
  assert.deepEqual(proof, {
    subject: target,
    workspaceId: workspace,
    clientId,
    scopes: ["invoice.read", "invoice.write", "members.manage"],
  });
  await requireGrant();
  assert.equal(as.inspections - before, 3);
  const requests = lab.graph.requests.length;
  await requireGrant("forbidden", linked, { workspace: other });
  await requireGrant("forbidden", linked, { permission: "members.manage" });
  assert.deepEqual(
    await consumer.call("roles", { actor: "resource", workspace }, undefined, linked),
    { roles: [] },
  );
  await consumer.call(
    "list",
    { actor: "resource", target, page: { limit: 10 } },
    "unauthenticated",
    linked,
  );
  assert.equal(lab.graph.requests.length, requests);
  await consumer.call("verify", { raw: issued.accessToken }, "unauthenticated");
  await consumer.call(
    "authenticate",
    { actor: "wrong", credential: { clientId: session.clientId, handle: issued.accessToken } },
    "unauthenticated",
  );
  await authenticate(issued, linked, "unauthenticated", resource + "/other");
  await authenticate(issued, {}, "unauthenticated");
  await authenticate(issued, { ...linked, linkDown: true }, "unavailable");
  for (const changes of [
    { productId: "another" },
    { environment: "production" },
    { issuer: lab.stack.issuer },
    { sessionIssuer: as.issuer },
    { subject: "another-human" },
    { resource: resource + "/other" },
    { clientId: "another-client" },
    { tokenDigest: digest(secret()) },
    { tokenId: randomUUID() },
  ])
    await authenticate(
      issued,
      { ...linked, oauthGrant: { ...linked.oauthGrant, ...changes } },
      "unauthenticated",
    );
  for (const changes of [
    { subject: lab.users.operator.id },
    { clientId: admin.clientId },
    { handle: secret() },
  ]) {
    await authenticate(
      issued,
      { ...linked, oauthLink: { ...session, ...changes } },
      "unauthenticated",
    );
  }
  await authenticate(as.issue(format), linked, "unauthenticated");
  for (const change of [
    { aud: "https://product.example/other" },
    { client_id: "wrong-client" },
    { iss: lab.stack.issuer },
    { exp: 1 },
    { cnf: { jkt: "unsupported" } },
  ]) {
    const bad = as.issue(format, change);
    await authenticate(bad, grant(bad), "unauthenticated");
  }
  if (format === "jwt") {
    const id = as.issue(format, {}, "JWT");
    await authenticate(id, grant(id), "unauthenticated");
    const different = as.issue(format);
    different.live.client_id = "other";
    await authenticate(different, grant(different), "unauthenticated");
  }

  stage = "scope enforcement";
  const read = as.issue(format, { scope: "invoice.read" });
  await authenticate(read, grant(read));
  await requireGrant(undefined, grant(read));
  await requireGrant("forbidden", grant(read), { permission: "invoice.approve" });
  await authenticate();
  await requireGrant(undefined, linked, { permission: "invoice.approve" });
  stage = "grant revoked while checking the workspace";
  as.revokedAt = as.inspections + 2;
  await requireGrant("unauthenticated");
  assert.equal(as.inspections, as.revokedAt);
  stage = "live source revocation";
  await authenticate();
  issued.live.active = false;
  await requireGrant("unauthenticated");
  await authenticate(issued, linked, "unauthenticated");
  issued.live.active = true;
  await authenticate();
  issued.live.scope = "invoice.read";
  await requireGrant("unauthenticated");
  issued.live.scope = "invoice.read invoice.write members.manage";
  await authenticate();
  as.down = true;
  try {
    await requireGrant("unavailable");
  } finally {
    as.down = false;
  }
  await requireGrant("unauthenticated", {});
  await requireGrant("unauthenticated", {
    ...linked,
    oauthLink: { ...session, workspaceId: other },
  });
  stage = "workspace removal";
  await management("remove", { workspace, target });
  await authenticate();
  await requireGrant("forbidden");
  await add();
  await authenticate();
  await requireGrant();
  stage = "another runtime cannot reuse the restricted actor";
  await consumer.call("init", { options: configured(lab, as, format), effect: kind === "effect" });
  const checksBeforeSubstitution = lab.graph.requests.length;
  const probesBeforeSubstitution = as.inspections;
  await requireGrant("unauthenticated");
  assert.equal(as.inspections, probesBeforeSubstitution);
  assert.equal(lab.graph.requests.length, checksBeforeSubstitution);
  await authenticate();
  await requireGrant();
  stage = "bound revocation";
  if (format === "jwt") await management("revoke", { target: credential.sessionId });
  else await management("revokeByClient", { target: session.clientId });
  await requireGrant("unauthenticated");
  await authenticate(issued, linked, "unauthenticated");
  await owner.call("authenticate", { actor: "owner", credential: admin });

  stage = "audit";
  const { rows } = await lab.sql
    .query(`SELECT event, d.event_id AS queued FROM heimdall.audit_events e
    LEFT JOIN heimdall.audit_deliveries d ON (e.product_id,e.environment,e.event_id)=(d.product_id,d.environment,d.event_id) AND d.sink_id='siem'`);
  const outcomes = new Set();
  const allowed = new Set();
  const lateDenials = new Set();
  let authenticated = false;
  for (const { event, queued } of rows) {
    const text = Buffer.from(event.payload, "base64url").toString();
    const e = JSON.parse(text);
    assert(queued === e.eventId);
    assert(
      ![credential.handle, pkce.verifier, issued.accessToken, as.secret].some((value) =>
        text.includes(value),
      ),
    );
    if (
      e.tenantId !== workspace ||
      e.actor.clientId !== session.clientId ||
      e.actor.subject !== target
    )
      continue;
    if (e.eventType === "heimdall.authentication.completed") {
      if (e.outcome === "succeeded") authenticated = true;
      if (e.outcome === "deny" && e.reasonCode === "unauthenticated") lateDenials.add(e.requestId);
    }
    if (e.eventType === "heimdall.authorization.completed" && e.action === "invoice.read") {
      outcomes.add(e.outcome);
      if (e.outcome === "allow") allowed.add(e.requestId);
    }
  }
  assert(authenticated);
  assert.equal(
    [...lateDenials].filter((id) => allowed.has(id)).length,
    1,
    "missing correlated refusal after authorization",
  );
  assert(outcomes.has("allow") && outcomes.has("deny"));
}

async function forEachConsumer(lab, as, format, scenario) {
  for (const kind of ["go", "promise", "effect"]) {
    stage = "initialization";
    const pair = kind === "effect" ? ["go", "ts"] : ["ts", "go"];
    await openPair(
      lab,
      pair,
      (left, right) =>
        kind === "promise"
          ? scenario(lab, as, right, left, format, kind)
          : scenario(lab, as, left, right, format, kind),
      configured(lab, as, format),
    );
    console.log(kind, format, scenario.name, "passed");
  }
}

export async function runOAuth(installed) {
  calls = 0;
  await withIdentityLab(
    false,
    report,
    async (lab) => {
      await activate(lab);
      await providerBoundary(lab);
      await withOAuthProvider(resource, (as) =>
        forEachConsumer(lab, as, "opaque", authorizationCode),
      );
      await withResourceIssuer(async (as) => {
        for (const format of ["jwt", "opaque"]) await forEachConsumer(lab, as, format, exercise);
      });
    },
    { installed },
  );
  console.log(
    JSON.stringify({
      calls,
      installed: Boolean(installed),
      pkce: "S256",
      zitadelResourceAudience: false,
      resourceTokens: ["oidc-provider", "fixture"],
      checks: "passed",
    }),
  );
}

if (import.meta.main) {
  try {
    await runOAuth();
  } catch (error) {
    console.error("OAuth integration failed during " + stage);
    if (error instanceof assert.AssertionError) {
      console.error(
        error.stack
          .split("\n")
          .filter((line) => line.includes(" at "))
          .slice(0, 4)
          .join("\n"),
      );
      if (error.message.includes("result category"))
        console.error(error.message.split("\n")[0], error.actual, error.expected);
    }
    process.exitCode = 1;
  }
}
