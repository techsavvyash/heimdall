import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";

export const digest = (value) => createHash("sha256").update(value).digest("hex");
const secret = () => randomBytes(32).toString("base64url");
const scopeKey = (scope) =>
  JSON.stringify([
    scope.productId,
    scope.environment,
    scope.issuer,
    scope.audience,
    scope.clientId,
  ]);
const policyKey = (scope, workspace) => JSON.stringify([scopeKey(scope), workspace]);

// The real provider tests run separately. This controllable provider port
// marks the exact moments at which a refresh can be held across a cutoff.
export async function withIssuerPort(run) {
  const access = new Map();
  const refresh = new Map();
  const holds = new Map();
  const accessHolds = new Map();
  const revokeHolds = new Map();
  const rotations = new Map();
  const lostRefresh = new Set();
  let revocationAvailable = true;
  const rules = new Map();
  const directory = new Map();

  function issue(scope, subject, kind = "human", lifetimeMs = 300000) {
    const accessToken = secret();
    const refreshToken = kind === "human" ? secret() : undefined;
    const live = {
      issuer: scope.issuer,
      subject,
      audience: [scope.audience],
      clientId: kind === "human" ? scope.clientId : subject,
      active: true,
      expiresAt: Date.now() + lifetimeMs,
    };
    access.set(accessToken, { key: scopeKey(scope), live });
    if (refreshToken)
      refresh.set(refreshToken, { key: scopeKey(scope), subject, accessToken, used: false });
    return { live, tokens: { accessToken, refreshToken } };
  }

  function hold(map, token) {
    const arrived = Promise.withResolvers();
    const finish = Promise.withResolvers();
    map.set(token, { arrived, finish });
    return { arrived: arrived.promise, release: finish.resolve };
  }

  async function waitForHeld(map, token) {
    const pending = map.get(token);
    if (pending) {
      pending.arrived.resolve();
      await pending.finish.promise;
      map.delete(token);
    }
  }

  async function respond(path, input) {
    if (path === "/policy") {
      const rule = rules.get(policyKey(input, input.workspaceId)) ?? null;
      return rule === "outage" ? [503, null] : [200, rule];
    }
    const key = scopeKey(input.scope);
    if (path === "/verify") {
      const stored = access.get(input.token);
      await waitForHeld(accessHolds, input.token);
      return stored?.key === key ? [200, stored.live] : [401, null];
    }
    if (path === "/refresh") {
      const stored = refresh.get(input.token);
      if (stored?.key !== key || stored.used) return [401, null];
      stored.used = true;
      const next = issue(input.scope, stored.subject);
      rotations.set(input.token, next.tokens);
      await waitForHeld(holds, input.token);
      if (lostRefresh.delete(input.token)) return [503, null];
      return [
        200,
        {
          evidence: {
            ...next.live,
            kind: "human",
            source: "refresh",
            proofId: digest(input.token),
          },
          tokens: next.tokens,
        },
      ];
    }
    if (path === "/revoke") {
      await waitForHeld(revokeHolds, input.token);
      if (!revocationAvailable) return [503, null];
      const stored = refresh.get(input.token);
      if (stored?.key !== key) return [401, null];
      if (!stored.used) {
        stored.used = true;
        access.get(stored.accessToken).live.active = false;
      }
      return [200, null];
    }
    return [404, null];
  }

  const server = createServer(async (request, response) => {
    try {
      if (request.method === "GET") {
        const subject = request.url.slice(request.url.lastIndexOf("/") + 1);
        const state = directory.get(subject);
        if (!state || request.headers.authorization !== "Bearer test-directory") {
          response.writeHead(401).end();
          return;
        }
        const body = request.url.startsWith("/v2/users/")
          ? { user: { userId: subject, state, human: {}, details: { resourceOwner: "org" } } }
          : { id: subject, active: state === "USER_STATE_ACTIVE", externalId: "directory-key" };
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
        return;
      }
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const [status, body] = await respond(
        request.url,
        JSON.parse(Buffer.concat(chunks).toString("utf8")),
      );
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    } catch {
      response.writeHead(503).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    return await run({
      address: `http://127.0.0.1:${server.address().port}`,
      issue,
      holdRefresh: (token) => hold(holds, token),
      holdAccess: (token) => hold(accessHolds, token),
      holdRevoke: (token) => hold(revokeHolds, token),
      successor: (token) => rotations.get(token),
      loseRotation: (token) => lostRefresh.add(token),
      refreshable: (token) => refresh.get(token)?.used === false,
      setRevocationAvailable: (available) => {
        revocationAvailable = available;
      },
      setRule: (scope, workspace, rule) => rules.set(policyKey(scope, workspace), rule),
      setDirectoryState: (subject, state) => directory.set(subject, "USER_STATE_" + state),
      inactivate: (token) => {
        access.get(token).live.active = false;
      },
    });
  } finally {
    for (const { finish } of [...holds.values(), ...accessHolds.values(), ...revokeHolds.values()])
      finish.resolve();
    await new Promise((resolve) => server.close(resolve));
  }
}
