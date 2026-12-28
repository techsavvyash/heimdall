import { awaitCreatedHuman } from "./provisioning.mjs";
import assert from "node:assert/strict";
import { createHash, createPublicKey, randomBytes, randomUUID, verify } from "node:crypto";

const clientService = "/zitadel.application.v2.ApplicationService/CreateApplication";
const projectService = "/zitadel.project.v2.ProjectService/CreateProject";

export const audienceScope = (project) => `urn:zitadel:iam:org:project:id:${project}:aud`;

async function send(url, options) {
  try {
    return await fetch(url, { redirect: "error", signal: AbortSignal.timeout(15_000), ...options });
  } catch {
    throw new Error("Issuer lab HTTP request failed");
  }
}

async function responseJSON(response) {
  try {
    return await response.json();
  } catch {
    throw new Error(`Issuer lab received invalid JSON (HTTP ${response.status})`);
  }
}

export function expectOAuthFailure(result, stage, error = "invalid_grant") {
  const safeErrors = [
    "invalid_client",
    "invalid_grant",
    "invalid_request",
    "unauthorized_client",
    "server_error",
  ];
  const actual = safeErrors.find((code) => result.body.error === code) ?? "unknown error";
  assert(
    result.status === 400 && actual === error,
    `${stage}: expected HTTP 400 ${error}, received HTTP ${result.status} ${actual}`,
  );
  assert(!result.body.access_token && !result.body.refresh_token, `${stage}: received tokens`);
}

export async function createFixture(
  { issuer, adminToken, loginToken },
  { cli = false, callbacks = {} } = {},
) {
  const origin = new URL(issuer).origin;

  function sameIssuer(url) {
    const target = new URL(url, issuer);
    assert(target.origin === origin, "Issuer lab refuses off-origin requests");
    return target;
  }

  async function api(method, path, body, credential = adminToken) {
    const response = await send(sameIssuer(path), {
      method,
      headers: {
        ...(credential ? { authorization: `Bearer ${credential}` } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    assert(response.ok, `${method} ${path.split("/")[1]}: HTTP ${response.status}`);
    return response.status === 204 ? null : responseJSON(response);
  }

  async function form(url, values, client) {
    const params = new URLSearchParams(values);
    const headers = {};
    if (client?.clientSecret) {
      const credentials = Buffer.from(`${client.clientId}:${client.clientSecret}`).toString(
        "base64",
      );
      headers.authorization = `Basic ${credentials}`;
    } else if (client) {
      params.set("client_id", client.clientId);
    }
    const response = await send(sameIssuer(url), { method: "POST", headers, body: params });
    return { status: response.status, body: await responseJSON(response) };
  }

  const discovery = await api("GET", "/.well-known/openid-configuration", undefined, "");
  assert(discovery.issuer === issuer, "Discovery reported an unexpected issuer");
  const { keys } = await api("GET", discovery.jwks_uri, undefined, "");
  const { organizationId } = await api("POST", "/v2/organizations", { name: "Issuer Laboratory" });
  const { projectId: project } = await api("POST", projectService, {
    organizationId,
    name: "Same Audience",
  });
  const { projectId: unrelatedProject } = await api("POST", projectService, {
    organizationId,
    name: "Unrelated Audience",
  });
  assert(organizationId && project && unrelatedProject && project !== unrelatedProject);

  async function register(name, projectId, isNative = false) {
    const redirectUri =
      callbacks[name] ??
      (isNative ? "http://127.0.0.1:49152/callback" : `https://${name}.example.invalid/callback`);
    const { oidcConfiguration: client } = await api("POST", clientService, {
      projectId,
      name,
      oidcConfiguration: {
        redirectUris: [redirectUri],
        responseTypes: ["OIDC_RESPONSE_TYPE_CODE"],
        grantTypes: ["OIDC_GRANT_TYPE_AUTHORIZATION_CODE", "OIDC_GRANT_TYPE_REFRESH_TOKEN"],
        applicationType: isNative ? "OIDC_APP_TYPE_NATIVE" : "OIDC_APP_TYPE_WEB",
        authMethodType: isNative ? "OIDC_AUTH_METHOD_TYPE_NONE" : "OIDC_AUTH_METHOD_TYPE_BASIC",
        accessTokenType: "OIDC_TOKEN_TYPE_JWT",
      },
    });
    assert(client?.clientId && !client.nonCompliant, "Expected a compliant OIDC registration");
    assert(
      Boolean(client.clientSecret) !== isNative,
      "Unexpected OIDC client-secret configuration",
    );
    return { ...client, redirectUri, name };
  }

  const web = await register("web", project);
  const native = await register("native", project, true);
  const commandLine = cli ? await register("cli", project, true) : undefined;
  const unrelated = await register("unrelated", unrelatedProject);
  assert(web.clientId !== native.clientId, "Expected distinct clients sharing one project");

  async function human(name) {
    const password = `Lab-Aa1!${randomBytes(24).toString("hex")}`;
    const { id } = await api("POST", "/v2/users/new", {
      organizationId,
      username: name,
      human: {
        profile: { givenName: "Laboratory", familyName: name },
        email: { email: `${name}@example.invalid`, isVerified: true },
        password: { password, changeRequired: false },
      },
    });
    assert(id, "Expected a human subject");
    await awaitCreatedHuman(async () => {
      const response = await send(sameIssuer(`/v2/users/${id}`), {
        headers: { authorization: `Bearer ${adminToken}` },
      });
      return { status: response.status, body: await responseJSON(response) };
    });
    return { id, password };
  }

  async function createSession(user) {
    const session = await api(
      "POST",
      "/v2/sessions",
      {
        checks: { user: { userId: user.id }, password: { password: user.password } },
        lifetime: "3600s",
      },
      loginToken,
    );
    assert(session.sessionId && session.sessionToken, "Expected a password-authenticated session");
    return session;
  }

  async function redirect(url) {
    const response = await send(sameIssuer(url), { redirect: "manual" });
    assert(
      [302, 303, 307].includes(response.status) && response.headers.has("location"),
      `Expected an issuer redirect (HTTP ${response.status})`,
    );
    await response.body?.cancel();
    return new URL(response.headers.get("location"), issuer);
  }

  async function authorize(client, session, nonce = randomUUID(), includeAPI = false, resource) {
    const verifier = randomBytes(32).toString("base64url");
    const state = randomUUID();
    const query = new URLSearchParams({
      client_id: client.clientId,
      redirect_uri: client.redirectUri,
      response_type: "code",
      scope: `openid profile offline_access ${audienceScope(project)}${includeAPI ? " urn:zitadel:iam:org:project:id:zitadel:aud" : ""}`,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      ...(resource ? { resource } : {}),
      nonce,
      state,
    });
    const url = sameIssuer(discovery.authorization_endpoint);
    url.search = query.toString();
    const login = await redirect(url);
    assert(login.origin === issuer, "Expected the local Login API redirect");
    const authRequestId = login.searchParams.get("authRequest");
    assert(authRequestId, "Expected an authorization request ID");
    const { callbackUrl } = await api(
      "POST",
      `/v2/oidc/auth_requests/${authRequestId}`,
      {
        session: { sessionId: session.sessionId, sessionToken: session.sessionToken },
      },
      loginToken,
    );
    let target = new URL(callbackUrl);
    for (let count = 0; target.origin === issuer && count < 4; count++) {
      target = await redirect(target);
    }
    assert(
      target.origin + target.pathname === client.redirectUri,
      "Unexpected callback destination",
    );
    assert(target.searchParams.get("state") === state, "Unexpected callback state");
    const code = target.searchParams.get("code");
    assert(code, "Expected an authorization code");
    return {
      code,
      verifier,
      nonce,
      redirectUri: client.redirectUri,
      ...(resource ? { resource } : {}),
    };
  }

  const grant = (values, client) => form(discovery.token_endpoint, values, client);
  const exchange = (attempt, client) =>
    grant(
      {
        grant_type: "authorization_code",
        code: attempt.code,
        redirect_uri: attempt.redirectUri,
        code_verifier: attempt.verifier,
        ...(attempt.resource ? { resource: attempt.resource } : {}),
      },
      client,
    );
  const refresh = (refreshToken, client) =>
    grant(
      {
        grant_type: "refresh_token",
        refresh_token: refreshToken,
      },
      client,
    );

  async function introspect(token, client = web) {
    const { status, body } = await form(discovery.introspection_endpoint, { token }, client);
    assert.equal(status, 200, "Expected a successful introspection response");
    return body;
  }

  function verifiedJWT(token, subject, audience) {
    assert(typeof token === "string", "Expected a signed token");
    const parts = token.split(".");
    assert.equal(parts.length, 3, "Expected a compact signed JWT");
    let header;
    let payload;
    try {
      header = JSON.parse(Buffer.from(parts[0], "base64url"));
      payload = JSON.parse(Buffer.from(parts[1], "base64url"));
    } catch {
      throw new Error("Issuer lab received malformed signed JWT");
    }
    const key = keys.find((candidate) => candidate.kid === header.kid && candidate.kty === "RSA");
    assert(header.alg === "RS256" && key, "Expected a published RS256 signing key");
    assert(
      verify(
        "RSA-SHA256",
        Buffer.from(`${parts[0]}.${parts[1]}`),
        createPublicKey({ key, format: "jwk" }),
        Buffer.from(parts[2], "base64url"),
      ),
      "Invalid issuer signature",
    );
    assert(
      payload.iss === issuer && payload.sub === subject && [payload.aud].flat().includes(audience),
      "Signed issuer, subject, or audience mismatch",
    );
    assert(payload.exp > Date.now() / 1000, "Expected unexpired token");
    return { header, payload };
  }

  return {
    api,
    authorize,
    createSession,
    exchange,
    grant,
    human,
    introspect,
    organizationId,
    project,
    refresh,
    unrelated,
    unrelatedProject,
    async registerPreview() {
      const { projectId } = await api("POST", projectService, { organizationId, name: "Preview" });
      return { project: projectId, web: await register("preview", projectId) };
    },
    verifiedJWT,
    web,
    native,
    cli: commandLine,
    deleteSession: (session) =>
      api("DELETE", `/v2/sessions/${session.sessionId}`, undefined, loginToken),
  };
}
