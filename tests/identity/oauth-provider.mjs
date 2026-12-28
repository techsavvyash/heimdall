// A real authorization server on a disposable loopback port. Only the user's
// login and consent screens are automated. Codes, PKCE, grants, introspection
// and revocation are all handled by oidc-provider.
import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { Provider } from "oidc-provider";
import { secret } from "./lab.mjs";

const account = "test-human";
const redirect = "http://127.0.0.1:45157/callback";
const clientId = "desktop";

function configure(issuer, resource, apiSecret) {
  const key = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({
    format: "jwk",
  });
  return new Provider(issuer, {
    cookies: { keys: [secret(), secret()] },
    jwks: { keys: [{ ...key, use: "sig", alg: "RS256", kid: "test" }] },
    routes: { introspection: "/introspect" },
    clients: [
      {
        client_id: clientId,
        token_endpoint_auth_method: "none",
        application_type: "native",
        grant_types: ["authorization_code"],
        response_types: ["code"],
        redirect_uris: [redirect],
      },
      {
        client_id: "api",
        client_secret: apiSecret,
        token_endpoint_auth_method: "client_secret_basic",
        redirect_uris: ["https://product.example/callback"],
      },
    ],
    async findAccount(_, id) {
      if (id === account)
        return {
          accountId: id,
          async claims() {
            return { sub: id };
          },
        };
    },
    interactions: { url: (_, interaction) => "/interaction/" + interaction.uid },
    features: {
      devInteractions: { enabled: false },
      introspection: {
        enabled: true,
        allowedPolicy: (_, client, token) =>
          client.clientId === "api" && token.kind === "AccessToken" && token.aud === resource,
      },
      revocation: {
        enabled: true,
        allowedPolicy: (_, client, token) => token.clientId === client.clientId,
      },
      resourceIndicators: {
        enabled: true,
        getResourceServerInfo(_, indicator) {
          assert.equal(indicator, resource);
          return {
            scope: "invoice.read invoice.write",
            audience: resource,
            accessTokenFormat: "opaque",
          };
        },
      },
    },
    pkce: { required: () => true },
  });
}

function withConsent(provider) {
  const handle = provider.callback();
  return async (req, res) => {
    if (!req.url.startsWith("/interaction/")) return handle(req, res);
    try {
      const { prompt, params, session, grantId } = await provider.interactionDetails(req, res);
      if (prompt.name === "login") {
        return await provider.interactionFinished(
          req,
          res,
          { login: { accountId: account } },
          { mergeWithLastSubmission: false },
        );
      }
      assert.equal(prompt.name, "consent");
      const grant = grantId
        ? await provider.Grant.find(grantId)
        : new provider.Grant({ accountId: session.accountId, clientId: params.client_id });
      const { missingOIDCScope, missingResourceScopes } = prompt.details;
      if (missingOIDCScope) grant.addOIDCScope(missingOIDCScope.join(" "));
      for (const [indicator, scopes] of Object.entries(missingResourceScopes ?? {}))
        grant.addResourceScope(indicator, scopes.join(" "));
      await provider.interactionFinished(
        req,
        res,
        { consent: { grantId: await grant.save() } },
        { mergeWithLastSubmission: true },
      );
    } catch {
      res.writeHead(500).end();
    }
  };
}

async function authorize(issuer, resource, pkce) {
  const state = randomUUID();
  let url =
    issuer +
    "/auth?" +
    new URLSearchParams({
      state,
      resource,
      scope: "openid invoice.read",
      redirect_uri: redirect,
      client_id: clientId,
      code_challenge: pkce.codeChallenge,
      code_challenge_method: pkce.codeChallengeMethod,
      response_type: "code",
    });
  const cookies = new Map();
  for (let step = 0; step < 8; step++) {
    if (url.startsWith(redirect + "?")) break;
    assert(new URL(url).origin === issuer);
    const response = await fetch(url, {
      headers: { cookie: [...cookies].map(([k, v]) => k + "=" + v).join("; ") },
      redirect: "manual",
    });
    await response.body?.cancel();
    const next = response.headers.get("location");
    assert(next);
    for (const part of response.headers.getSetCookie()) {
      const pair = part.split(";")[0];
      const split = pair.indexOf("=");
      const name = pair.slice(0, split),
        value = pair.slice(split + 1);
      if (value) cookies.set(name, value);
      else cookies.delete(name);
    }
    url = new URL(next, url).href;
  }
  const cb = new URL(url);
  assert(
    cb.origin + cb.pathname === redirect &&
      cb.searchParams.get("state") === state &&
      cb.searchParams.get("iss") === issuer &&
      cb.searchParams.has("code"),
  );
  return cb.searchParams.get("code");
}

export async function withOAuthProvider(resource, run) {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const issuer = "http://127.0.0.1:" + server.address().port;
  const apiSecret = secret();
  try {
    server.on("request", withConsent(configure(issuer, resource, apiSecret)));
    async function post(path, values) {
      const response = await fetch(issuer + path, {
        method: "POST",
        redirect: "manual",
        body: new URLSearchParams(values),
      });
      return response;
    }
    async function issue(pkce, wrongVerifier = false) {
      const code = await authorize(issuer, resource, pkce);
      const exchange = await post("/token", {
        grant_type: "authorization_code",
        client_id: clientId,
        code,
        resource,
        redirect_uri: redirect,
        code_verifier: wrongVerifier ? secret() : pkce.verifier,
      });
      const body = await exchange.json();
      if (wrongVerifier) {
        assert.equal(exchange.status, 400);
        assert.equal(body.error, "invalid_grant");
        return;
      }
      assert.equal(exchange.status, 200);
      const token = body.access_token;
      assert(token);
      return {
        token,
        async revoke() {
          const res = await post("/token/revocation", {
            client_id: clientId,
            token,
            token_type_hint: "access_token",
          });
          await res.body?.cancel();
          assert.equal(res.status, 200);
        },
      };
    }
    await run({ issuer, clientId, secret: apiSecret, account, issue });
  } finally {
    server.close();
    server.closeAllConnections();
  }
}
