import { createPrivateKey, sign } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { providerId } from "./provider-state.mjs";

const jwtPart = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
const organizationSearch = "/v2/organizations/_search";
const organizationName = "Heimdall Documents Demo";
const projectAPI = "/zitadel.project.v2.ProjectService/";

export function systemCredential(issuer, name, pem) {
  if (
    issuer !== "http://127.0.0.1:8088" ||
    !["heimdall-fixture-admin", "login-client"].includes(name)
  )
    throw new Error("Documents system credentials require the pinned local issuer and account");
  const key = createPrivateKey(pem);
  if (key.asymmetricKeyType !== "rsa") throw new Error("Expected a Documents RSA system key");
  return () => {
    const iat = Math.floor(Date.now() / 1000);
    const header = jwtPart({ alg: "RS256", typ: "JWT", kid: name });
    const claims = jwtPart({ iss: name, sub: name, aud: issuer, iat, exp: iat + 180 });
    const input = header + "." + claims;
    return input + "." + sign("RSA-SHA256", Buffer.from(input), key).toString("base64url");
  };
}

function request(issuer, credentials, signal) {
  return async (
    method,
    path,
    body,
    { missing = false, headers = {}, stage, cleanup = false } = {},
  ) => {
    const operation = cleanup
      ? AbortSignal.timeout(5000)
      : AbortSignal.any([signal, AbortSignal.timeout(5000)]);
    let response;
    try {
      response = await fetch(issuer + path, {
        method,
        headers: {
          authorization: "Bearer " + credentials(),
          accept: "application/json",
          "content-type": "application/json",
          "connect-protocol-version": "1",
          ...headers,
        },
        ...(body === undefined
          ? {}
          : { body: typeof body === "string" ? body : JSON.stringify(body) }),
        redirect: "error",
        signal: operation,
      });
    } catch {
      operation.throwIfAborted();
      throw new Error(`Could not reach ZITADEL to ${stage}`);
    }
    if (!response.ok) {
      await response.body?.cancel();
      if (missing && response.status === 404) return null;
      throw new Error(`ZITADEL could not ${stage} (HTTP ${response.status})`);
    }
    if (response.status === 204) return {};
    try {
      return await response.json();
    } catch {
      throw new Error(`ZITADEL returned invalid data while trying to ${stage}`);
    }
  };
}

export function provider(issuer, admin, login, signal) {
  const api = request(issuer, admin, signal);
  const session = request(issuer, login, signal);
  const organizations = async (filter) => {
    const page = await api(
      "POST",
      organizationSearch,
      { query: { limit: 2 }, queries: [filter] },
      { stage: "read organizations" },
    );
    const result = page?.result ?? [];
    if (
      !page?.details ||
      !Array.isArray(result) ||
      result.length > 1 ||
      Number(page.details.totalResult ?? 0) !== result.length
    )
      throw new Error("Documents organization lookup is invalid or ambiguous");
    return result[0] ?? null;
  };
  return {
    async findOrganization(id) {
      return organizations({ idQuery: { id } });
    },
    async findOrganizationByName() {
      return organizations({
        nameQuery: { name: organizationName, method: "TEXT_QUERY_METHOD_EQUALS" },
      });
    },
    async createOrganization(id) {
      const result = await api(
        "POST",
        "/v2/organizations",
        { organizationId: id, name: organizationName },
        { stage: "create the Documents organization" },
      );
      if (result?.organizationId !== id)
        throw new Error("Documents organization creation could not be confirmed");
    },
    verifyOrganization(org, id) {
      if (
        org?.id !== id ||
        org.state !== "ORGANIZATION_STATE_ACTIVE" ||
        org.name !== organizationName
      )
        throw new Error("Documents organization has changed at ZITADEL");
    },
    async apiAudience() {
      const org = await organizations({ defaultQuery: {} });
      if (!providerId(org?.id) || org.state !== "ORGANIZATION_STATE_ACTIVE")
        throw new Error("Cannot determine the default ZITADEL organization");
      const page = await api(
        "POST",
        projectAPI + "ListProjects",
        {
          pagination: { limit: 2 },
          filters: [
            { organizationIdFilter: { organizationId: org.id, type: "OWNED" } },
            { projectNameFilter: { projectName: "ZITADEL", method: "TEXT_FILTER_METHOD_EQUALS" } },
          ],
        },
        { stage: "read the ZITADEL API project" },
      );
      const project = page?.projects?.[0];
      if (
        !Array.isArray(page?.projects) ||
        page.projects.length !== 1 ||
        Number(page.pagination?.totalResult) !== 1 ||
        project.organizationId !== org.id ||
        project.name !== "ZITADEL" ||
        project.state !== "PROJECT_STATE_ACTIVE" ||
        !providerId(project.projectId)
      )
        throw new Error("Cannot identify the active ZITADEL API project");
      return project.projectId;
    },
    async findUser(id) {
      const profile = await api("GET", "/v2/users/" + id, undefined, {
        missing: true,
        stage: "read a Documents identity",
      });
      if (profile === null) return null;
      if (!profile?.user) throw new Error("ZITADEL returned an invalid Documents identity");
      return profile.user;
    },
    async createUser(organizationId, name, { id, password }) {
      const result = await api(
        "POST",
        "/v2/users/new",
        {
          organizationId,
          userId: id,
          username: name,
          human: {
            profile: { givenName: "Documents", familyName: name },
            email: { email: `${name}@documents.example.invalid`, isVerified: true },
            password: { password, changeRequired: false },
          },
        },
        { stage: "create a Documents identity" },
      );
      if (result?.id !== id) throw new Error("Documents identity creation could not be confirmed");
    },
    verifyUser(user, organizationId, name, { id, identifier }) {
      const loginName = user?.preferredLoginName;
      if (
        user?.userId !== id ||
        user.details?.resourceOwner !== organizationId ||
        user.username !== name ||
        user.state !== "USER_STATE_ACTIVE" ||
        !user.human ||
        user.machine ||
        user.human.passwordChangeRequired === true ||
        user.human.email?.email !== `${name}@documents.example.invalid` ||
        user.human.email?.isVerified !== true ||
        typeof loginName !== "string" ||
        !user.loginNames?.includes(loginName) ||
        (identifier !== null && identifier !== loginName)
      )
        throw new Error("Documents identity has changed at ZITADEL");
      return loginName;
    },
    async verifyRoster(organizationId, ids) {
      const { result, details } = await api(
        "POST",
        "/v2/users",
        {
          query: { limit: 4 },
          queries: [{ organizationIdQuery: { organizationId } }],
        },
        { stage: "verify the Documents roster" },
      );
      if (
        String(details?.totalResult) !== String(ids.length) ||
        result?.length !== ids.length ||
        ids.some((id) => !result.some((user) => user.userId === id))
      )
        throw new Error("Documents organization has an unexpected roster");
    },
    async verifyPassword(organizationId, { id, identifier, password }) {
      const stage = "verify an existing Documents login";
      const { sessionId, sessionToken } = await session(
        "POST",
        "/v2/sessions",
        {
          checks: { user: { loginName: identifier }, password: { password } },
          lifetime: "60s",
        },
        { stage },
      );
      if (!providerId(sessionId) || typeof sessionToken !== "string" || !sessionToken)
        throw new Error("ZITADEL returned invalid Documents login evidence");
      try {
        const { session: observed } = await session("GET", "/v2/sessions/" + sessionId, undefined, {
          stage,
        });
        if (
          observed?.id !== sessionId ||
          observed.factors?.user?.id !== id ||
          observed.factors.user.organizationId !== organizationId ||
          !observed.factors.password?.verifiedAt
        )
          throw new Error("Documents login belongs to a different ZITADEL identity");
      } finally {
        await session(
          "DELETE",
          "/v2/sessions/" + sessionId,
          { sessionToken },
          { cleanup: true, stage: "end the Documents login verification session" },
        );
      }
    },
    async verifyClient({ clientId, secret }) {
      const formPart = (value) => new URLSearchParams({ value }).toString().slice(6);
      const proof = Buffer.from(formPart(clientId) + ":" + formPart(secret)).toString("base64");
      const result = await api(
        "POST",
        "/oauth/v2/introspect",
        new URLSearchParams({ token: "documents-seed-client-check" }).toString(),
        {
          headers: {
            authorization: "Basic " + proof,
            "content-type": "application/x-www-form-urlencoded",
          },
          stage: "verify the existing Documents client credential",
        },
      );
      if (result?.active !== false)
        throw new Error("ZITADEL did not confirm the Documents client credential");
    },
  };
}

export async function awaitProjection(read, signal) {
  const deadline = performance.now() + 5000;
  for (;;) {
    const item = await read();
    if (item || performance.now() >= deadline) return item;
    await delay(50, undefined, { signal });
  }
}
