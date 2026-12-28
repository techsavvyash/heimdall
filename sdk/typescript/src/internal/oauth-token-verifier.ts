import { bounded } from "./cancellation.js";
import { validClientId, validateEndpoint } from "./endpoints.js";
import { checkCancellation, HeimdallError } from "./errors.js";
import { encodeIdentity } from "./identity-encoding.js";
import { readObjectJSON } from "./object-json.js";
import { grantedScopes } from "./scopes.js";
import { readBoundedProviderBody, TokenVerifier } from "./token-verifier.js";

export type OAuthTokenConfig = {
  issuer: string;
  resource: string;
  jwksUri: string;
  introspectionEndpoint: string;
  clientId: string;
  profile: "production" | "loopback";
  // Opaque mode requires an introspection endpoint that accepts only access tokens.
  format: "jwt" | "opaque";
  clientSecret: (signal: AbortSignal) => Promise<string>;
};

export type OAuthProof = Readonly<{
  subject: string;
  clientId: string;
  tokenId: string;
  grantedScopes: readonly string[];
  expiresAt: number;
}>;

type Claims = Record<string, unknown>;
type SignedProof = Omit<OAuthProof, "grantedScopes"> & {
  grantedScopes: readonly string[] | undefined;
};
const maxSeconds = Math.floor(Number.MAX_SAFE_INTEGER / 1000);

function visibleIdentifier(value: unknown): value is string {
  return typeof value === "string" && /^[\x21-\x7e]{1,512}(?![\s\S])/.test(value);
}

function onlyAudience(audience: unknown, resource: string): boolean {
  return (
    audience === resource ||
    (Array.isArray(audience) && audience.length === 1 && audience[0] === resource)
  );
}

function accessClaims(claims: Claims): boolean {
  return (
    !["nonce", "cnf", "act", "authorization_details"].some((claim) =>
      Object.hasOwn(claims, claim),
    ) &&
    (!Object.hasOwn(claims, "token_use") ||
      claims.token_use === "access" ||
      claims.token_use === "access_token") &&
    (!Object.hasOwn(claims, "azp") || claims.azp === claims.client_id)
  );
}

function validSeconds(value: unknown): value is number {
  return (
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= maxSeconds
  );
}

const formPart = (value: string) => new URLSearchParams({ v: value }).toString().slice(2);

export class OAuthTokenVerifier {
  private readonly config: OAuthTokenConfig;
  private readonly tokens: TokenVerifier | undefined;

  constructor(
    config: OAuthTokenConfig,
    private readonly now: () => number = Date.now,
    private readonly lifetime?: AbortSignal,
  ) {
    if (
      !config ||
      (config.format !== "jwt" && config.format !== "opaque") ||
      (config.profile !== "production" && config.profile !== "loopback") ||
      !validClientId(config.clientId) ||
      typeof config.clientSecret !== "function" ||
      typeof config.jwksUri !== "string"
    )
      throw new HeimdallError("invalid_argument");

    for (const endpoint of [config.issuer, config.resource, config.introspectionEndpoint]) {
      if (typeof endpoint !== "string") throw new HeimdallError("invalid_argument");
      validateEndpoint(endpoint, config.profile);
    }
    const origin = new URL(config.issuer).origin;
    if (config.format === "jwt" || config.jwksUri !== "") {
      validateEndpoint(config.jwksUri, config.profile);
      if (new URL(config.jwksUri).origin !== origin) throw new HeimdallError("invalid_argument");
    }
    if (new URL(config.introspectionEndpoint).origin !== origin)
      throw new HeimdallError("invalid_argument");
    this.config = { ...config };

    if (config.format === "jwt")
      this.tokens = new TokenVerifier({ ...config, audience: config.resource }, now, lifetime);
  }

  private async verifySigned(
    tokens: TokenVerifier,
    raw: string,
    signal: AbortSignal,
  ): Promise<SignedProof> {
    const { identity, payload: claims } = await tokens.verifyOAuthAccessToken(raw, signal);
    if (
      !onlyAudience(claims.aud, this.config.resource) ||
      !visibleIdentifier(claims.client_id) ||
      !visibleIdentifier(claims.jti) ||
      !accessClaims(claims)
    )
      throw new HeimdallError("unauthenticated");
    try {
      return {
        subject: identity.subject,
        clientId: claims.client_id,
        tokenId: claims.jti,
        expiresAt: identity.expiresAt,
        grantedScopes: claims.scope === undefined ? undefined : grantedScopes(claims.scope),
      };
    } catch {
      throw new HeimdallError("unauthenticated");
    }
  }

  private async introspect(raw: string, signal: AbortSignal): Promise<Claims> {
    try {
      return await bounded(async (operation) => {
        const secret = await this.config.clientSecret(operation);
        checkCancellation(operation);
        if (
          typeof secret !== "string" ||
          !secret ||
          !secret.isWellFormed() ||
          Buffer.byteLength(secret) > 4096
        )
          throw new Error();

        const credentials = formPart(this.config.clientId) + ":" + formPart(secret);
        const response = await fetch(this.config.introspectionEndpoint, {
          method: "POST",
          redirect: "error",
          signal: operation,
          headers: {
            accept: "application/json",
            "content-type": "application/x-www-form-urlencoded",
            authorization: "Basic " + Buffer.from(credentials).toString("base64"),
          },
          body: new URLSearchParams({ token: raw, token_type_hint: "access_token" }),
        });
        if (response.status !== 200) {
          await response.body?.cancel();
          throw new Error();
        }

        const data = await readBoundedProviderBody(response, 65536);
        const json = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
        const body = readObjectJSON(json, true);
        if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error();
        return body as Claims;
      }, signal);
    } catch {
      checkCancellation(signal);
      throw new HeimdallError("unavailable");
    }
  }

  private liveProof(body: Claims): OAuthProof {
    if (typeof body.active !== "boolean") throw new HeimdallError("unavailable");
    if (!body.active) throw new HeimdallError("unauthenticated");
    const { aud, iss, sub, client_id, jti, exp, nbf, iat, token_type } = body;
    if (
      (typeof aud !== "string" &&
        (!Array.isArray(aud) || !aud.every((value) => typeof value === "string"))) ||
      typeof iss !== "string" ||
      typeof sub !== "string" ||
      !visibleIdentifier(client_id) ||
      (jti !== undefined && !visibleIdentifier(jti)) ||
      !validSeconds(exp) ||
      exp === 0 ||
      (nbf !== undefined && !validSeconds(nbf)) ||
      (iat !== undefined && !validSeconds(iat)) ||
      typeof token_type !== "string"
    )
      throw new HeimdallError("unavailable");
    try {
      encodeIdentity(this.config.issuer, sub);
    } catch {
      throw new HeimdallError("unavailable");
    }

    const scopes = grantedScopes(body.scope);
    const expiresAt = exp * 1000;
    const now = this.now();
    if (
      iss !== this.config.issuer ||
      !onlyAudience(aud, this.config.resource) ||
      token_type.toLowerCase() !== "bearer" ||
      expiresAt <= now ||
      (nbf !== undefined && nbf * 1000 > now) ||
      (iat !== undefined && iat * 1000 > now) ||
      !accessClaims(body)
    )
      throw new HeimdallError("unauthenticated");

    return Object.freeze({
      subject: sub,
      clientId: client_id,
      tokenId: jti ?? "",
      grantedScopes: scopes,
      expiresAt,
    });
  }

  async verify(raw: string, signal: AbortSignal): Promise<OAuthProof> {
    const operation = AbortSignal.any([
      signal,
      ...(this.lifetime ? [this.lifetime] : []),
      AbortSignal.timeout(5000),
    ]);
    checkCancellation(operation);
    if (typeof raw !== "string" || raw.length > 16384) throw new HeimdallError("unauthenticated");

    let signed: SignedProof | undefined;
    if (this.tokens) {
      try {
        signed = await this.verifySigned(this.tokens, raw, operation);
      } catch (error) {
        checkCancellation(operation);
        throw error;
      }
    } else if (!/^[A-Za-z0-9_~+/-]+=*(?![\s\S])/.test(raw)) {
      throw new HeimdallError("unauthenticated");
    }

    const body = await this.introspect(raw, operation);
    checkCancellation(operation);
    const live = this.liveProof(body);
    if (!signed) return live;
    const signedScopes = signed.grantedScopes;
    if (
      signed.subject !== live.subject ||
      signed.clientId !== live.clientId ||
      (live.tokenId !== "" && signed.tokenId !== live.tokenId) ||
      live.expiresAt > signed.expiresAt ||
      (signedScopes && live.grantedScopes.some((scope) => !signedScopes.includes(scope)))
    )
      throw new HeimdallError("unauthenticated");
    return Object.freeze({ ...live, tokenId: signed.tokenId });
  }
}
