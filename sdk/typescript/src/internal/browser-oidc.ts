import { validateEndpoint } from "./endpoints.js";
import { boundedResponse } from "./cancellation.js";
import { checkCancellation, HeimdallError } from "./errors.js";
import { discoverOIDC } from "./oidc-discovery.js";
import { TokenVerifier, type FederatedSessionBinding } from "./token-verifier.js";

type Config = {
  issuer: string;
  profile: "production" | "loopback";
  clientId: string;
  audience: string;
  zitadelAPIAudience?: string;
  clientSecret: string;
  redirectUri: string;
};
type Claim = { nonce: string; pkceVerifier: string; federation?: FederatedSessionBinding };
const visible = (value: unknown, max: number): value is string =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= max &&
  !/[^\x21-\x7e]/.test(value);
const formEncode = (value: string) => new URLSearchParams([["v", value]]).toString().slice(2);

function clientAuthorization(clientId: string, clientSecret?: string) {
  if (!visible(clientId, 128) || (clientSecret !== undefined && !visible(clientSecret, 4096)))
    throw new HeimdallError("invalid_argument");
  return clientSecret === undefined
    ? undefined
    : "Basic " +
        Buffer.from(formEncode(clientId) + ":" + formEncode(clientSecret)).toString("base64");
}

export function createRefreshRevocationEndpoint(
  endpoint: string,
  clientId: string,
  clientSecret?: string,
) {
  validateEndpoint(endpoint, "loopback");
  const authorization = clientAuthorization(clientId, clientSecret);
  return async (refreshToken: string, caller: AbortSignal) => {
    checkCancellation(caller);
    if (!visible(refreshToken, 16384)) throw new HeimdallError("unavailable");
    const body = new URLSearchParams({ token: refreshToken, token_type_hint: "refresh_token" });
    if (authorization === undefined) body.set("client_id", clientId);
    const signal = AbortSignal.any([caller, AbortSignal.timeout(5000)]);
    try {
      const response = await boundedResponse(
        (signal) =>
          fetch(endpoint, {
            method: "POST",
            headers: authorization ? { authorization } : {},
            redirect: "error",
            body,
            signal,
          }),
        signal,
      );
      await response.body?.cancel();
      checkCancellation(signal);
      if (response.status !== 200) throw new Error();
    } catch {
      checkCancellation(signal);
      throw new HeimdallError("unavailable");
    }
  };
}

export async function createBrowserOIDC(
  config: Config,
  signal?: AbortSignal,
  lifetime?: AbortSignal,
) {
  const { issuer, profile, clientId, clientSecret, redirectUri, audience, zitadelAPIAudience } =
    config;
  validateEndpoint(redirectUri, profile);
  if (
    !visible(clientId, 128) ||
    !visible(clientSecret, 4096) ||
    (zitadelAPIAudience !== undefined && !visible(zitadelAPIAudience, 128))
  )
    throw new HeimdallError("invalid_argument");
  const metadata = await discoverOIDC(issuer, profile, signal);
  const verifier = new TokenVerifier(
    { issuer, profile, audience, jwksUri: metadata.jwks_uri },
    Date.now,
    lifetime,
  );
  const endpoint = createTokenEndpoint(metadata.token_endpoint, clientId, clientSecret);
  return {
    authorizationURL(state: string, nonce: string, pkceChallenge: string, organizationId?: string) {
      if (organizationId !== undefined && !/^[A-Za-z0-9_-]{1,128}(?![\s\S])/.test(organizationId))
        throw new HeimdallError("invalid_argument");
      const url = new URL(metadata.authorization_endpoint);
      url.search = new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: "code",
        scope: `openid profile offline_access urn:zitadel:iam:org:project:id:${audience}:aud${zitadelAPIAudience === undefined ? "" : " urn:zitadel:iam:org:project:id:zitadel:aud"}`,
        state,
        nonce,
        code_challenge: pkceChallenge,
        code_challenge_method: "S256",
      }).toString();
      if (organizationId !== undefined)
        url.searchParams.set(
          "scope",
          url.searchParams.get("scope")! + ` urn:zitadel:iam:org:id:${organizationId}`,
        );
      return url.href;
    },
    // Claim is supplied by the callback so no code is dispatched before a confirmed claim.
    async exchange(code: string, claim: () => Promise<Claim>, caller?: AbortSignal) {
      if (caller) checkCancellation(caller);
      if (!visible(code, 4096)) throw new HeimdallError("unauthenticated");
      const { nonce, pkceVerifier, federation } = await claim();
      const tokens = await endpoint.exchange(code, redirectUri, pkceVerifier, caller);
      const identity = await verifier.verifyIDToken(
        tokens.idToken,
        clientId,
        nonce,
        tokens.accessToken,
        caller,
        zitadelAPIAudience,
        federation,
      );
      const access = await verifier.verify(tokens.accessToken, caller);
      if (identity.subject !== access.subject) throw new HeimdallError("unauthenticated");
      return {
        identity,
        accessExpiresAt: access.expiresAt,
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
      };
    },
    refresh: endpoint.refresh,
  };
}

// A discovered, same-issuer endpoint. Only the configured public clients omit
// credentials. Never convert a failed confidential request into a public one.
export function createTokenEndpoint(
  tokenEndpoint: string,
  clientId: string,
  clientSecret?: string,
) {
  validateEndpoint(tokenEndpoint, "loopback");
  const authorization = clientAuthorization(clientId, clientSecret);
  async function requestTokens(body: URLSearchParams, caller?: AbortSignal) {
    if (caller) checkCancellation(caller);
    if (authorization === undefined) body.set("client_id", clientId);
    const signal = AbortSignal.any([AbortSignal.timeout(5000), ...(caller ? [caller] : [])]);
    let response: Response;
    let raw: string;
    try {
      response = await boundedResponse(
        (signal) =>
          fetch(tokenEndpoint, {
            method: "POST",
            headers: authorization
              ? { authorization, accept: "application/json" }
              : { accept: "application/json" },
            redirect: "error",
            body,
            signal,
          }),
        signal,
      );
      if (![200, 400].includes(response.status) || !response.body) {
        await response.body?.cancel();
        throw new Error();
      }
      const reader = response.body.getReader();
      const parts: Uint8Array[] = [];
      let length = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          length += value.length;
          if (length > 65536) throw new Error();
          parts.push(value);
        }
      } finally {
        await reader.cancel();
      }
      raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(parts));
    } catch {
      checkCancellation(signal);
      throw new HeimdallError("unavailable");
    }
    checkCancellation(signal);
    let payload: Record<string, unknown>;
    try {
      const value: unknown = JSON.parse(raw, (key, value: unknown) => {
        if (!key.isWellFormed() || (typeof value === "string" && !value.isWellFormed()))
          throw new Error();
        return value;
      });
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
      payload = value as Record<string, unknown>;
    } catch {
      throw new HeimdallError("unavailable");
    }
    if (response.status === 400 && payload.error === "invalid_grant")
      throw new HeimdallError("unauthenticated");
    if (
      response.status !== 200 ||
      payload.error !== undefined ||
      typeof payload.token_type !== "string" ||
      payload.token_type.toLowerCase() !== "bearer" ||
      !visible(payload.access_token, 16384) ||
      (payload.refresh_token !== undefined && !visible(payload.refresh_token, 16384))
    )
      throw new HeimdallError("unavailable");
    return {
      accessToken: payload.access_token,
      refreshToken: payload.refresh_token,
      idToken: payload.id_token,
    };
  }

  return {
    async exchange(code: string, redirectUri: string, pkceVerifier: string, caller?: AbortSignal) {
      if (!visible(code, 4096) || !visible(redirectUri, 2048) || !visible(pkceVerifier, 128))
        throw new HeimdallError("unauthenticated");
      const tokens = await requestTokens(
        new URLSearchParams({
          grant_type: "authorization_code",
          code,
          redirect_uri: redirectUri,
          code_verifier: pkceVerifier,
        }),
        caller,
      );
      if (!visible(tokens.idToken, 16384)) throw new HeimdallError("unavailable");
      return { ...tokens, idToken: tokens.idToken };
    },
    async refresh(refreshToken: string, caller?: AbortSignal) {
      if (!visible(refreshToken, 16384)) throw new HeimdallError("unauthenticated");
      const tokens = await requestTokens(
        new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: refreshToken,
        }),
        caller,
      );
      if (!tokens.refreshToken || tokens.refreshToken === refreshToken)
        throw new HeimdallError("unauthenticated");
      return { accessToken: tokens.accessToken, refreshToken: tokens.refreshToken };
    },
  };
}
