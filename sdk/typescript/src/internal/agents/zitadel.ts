import { decodeJwt } from "jose";
import type { ProviderEvidence } from "../binding.js";
import { validateEndpoint, validClientId } from "../endpoints.js";
import { checkCancellation, HeimdallError } from "../errors.js";
import { discoverOIDC } from "../oidc-discovery.js";
import { ascii } from "../sign-in/transport.js";
import { TokenVerifier } from "../token-verifier.js";
import { identifier } from "./assertion.js";
import type { ZitadelOptions } from "./types.js";

type JSONFields = Record<string, unknown>;
type Assertion = { flowDigest: string; subject: string; keyId: string; proofId: string };
const record = (value: unknown): JSONFields | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JSONFields)
    : undefined;
const unavailable = () => new HeimdallError("unavailable");

async function readJSON(response: Response, signal: AbortSignal) {
  const reader = response.body?.getReader();
  if (!reader) throw unavailable();
  try {
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 65536) throw unavailable();
      chunks.push(value);
    }
    checkCancellation(signal);
    const parsed = record(
      JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))),
    );
    if (!parsed) throw unavailable();
    return parsed;
  } finally {
    await reader.cancel();
  }
}

const formEncode = (value: string) => new URLSearchParams({ v: value }).toString().slice(2);
const audiences = (value: unknown): string[] | undefined => {
  const values: unknown[] = Array.isArray(value) ? value : [value];
  if (!values.every((aud): aud is string => typeof aud === "string" && aud.length > 0)) return;
  if (new Set(values).size === values.length) return values;
};

export class ZitadelAgentProvider {
  private constructor(
    private readonly issuer: string,
    private readonly options: ZitadelOptions,
    private readonly metadata: Awaited<ReturnType<typeof discoverOIDC>>,
    private readonly verifier: TokenVerifier,
  ) {}

  static async create(issuer: string, options: ZitadelOptions, signal: AbortSignal) {
    const profile = options?.transportProfile ?? "production";
    if (
      !options ||
      typeof issuer !== "string" ||
      !identifier(options.audience) ||
      !identifier(options.organizationId) ||
      (options.requireKeyExpiry !== undefined && typeof options.requireKeyExpiry !== "boolean") ||
      typeof options.managementCredential !== "function" ||
      !validClientId(options.introspection?.clientId) ||
      !ascii(options.introspection.clientSecret, 4096)
    )
      throw new HeimdallError("invalid_argument");
    validateEndpoint(issuer, profile);
    if (new URL(issuer).origin !== issuer) throw new HeimdallError("invalid_argument");
    const metadata = await discoverOIDC(issuer, profile, signal);
    return new ZitadelAgentProvider(
      issuer,
      { ...options, introspection: { ...options.introspection } },
      metadata,
      new TokenVerifier({
        issuer,
        profile,
        audience: options.audience,
        jwksUri: metadata.jwks_uri,
      }),
    );
  }

  async #request(
    url: string,
    request: RequestInit,
    signal: AbortSignal,
    accepted: readonly number[] = [200],
  ) {
    const bounded = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
    checkCancellation(bounded);
    try {
      const response = await fetch(url, {
        ...request,
        cache: "no-store",
        redirect: "error",
        signal: bounded,
      });
      if (!accepted.includes(response.status)) {
        await response.body?.cancel();
        throw unavailable();
      }
      return { status: response.status, body: await readJSON(response, bounded) };
    } catch {
      checkCancellation(bounded);
      throw unavailable();
    }
  }

  async #management(
    path: string,
    signal: AbortSignal,
    accepted: readonly number[],
    input?: JSONFields,
  ) {
    const bounded = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
    checkCancellation(bounded);
    let bearer: string;
    try {
      bearer = await this.options.managementCredential(bounded);
    } catch {
      checkCancellation(bounded);
      throw unavailable();
    }
    if (!ascii(bearer, 16384)) throw unavailable();
    return this.#request(
      this.issuer + path,
      {
        method: input === undefined ? "GET" : "POST",
        headers: {
          authorization: "Bearer " + bearer,
          accept: "application/json",
          ...(input === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(input === undefined ? {} : { body: JSON.stringify(input) }),
      },
      bounded,
      accepted,
    );
  }

  async #machineState(subject: string, signal: AbortSignal) {
    const { status, body } = await this.#management("/v2/users/" + subject, signal, [200, 404]);
    if (status === 404 && body.code === 5) return { state: "missing", assertionOnly: false };
    const user = record(body.user);
    if (
      user?.userId !== subject ||
      record(user.details)?.resourceOwner !== this.options.organizationId
    ) {
      throw new HeimdallError("unauthenticated");
    }
    const machine = record(user.machine);
    if (user.human !== undefined || !machine) throw new HeimdallError("unauthenticated");
    if (user.state === "USER_STATE_ACTIVE") {
      const assertionOnly =
        machine.accessTokenType === "ACCESS_TOKEN_TYPE_JWT" &&
        (machine.hasSecret === undefined || machine.hasSecret === false);
      return { state: "active", assertionOnly };
    }
    if (user.state === "USER_STATE_INACTIVE" || user.state === "USER_STATE_DELETED")
      return { state: "disabled", assertionOnly: false };
    throw new HeimdallError("unauthenticated");
  }

  async checkRegistration(subject: string, expectedKey: string, signal: AbortSignal) {
    const { state, assertionOnly } = await this.#machineState(subject, signal);
    if (state !== "active" || !assertionOnly) throw new HeimdallError("unauthenticated");
    const { body } = await this.#management("/v2/users/keys/search", signal, [200], {
      pagination: { limit: 2 },
      filters: [{ userIdFilter: { id: subject } }],
    });
    const result = body.result;
    const only = Array.isArray(result) && result.length === 1 ? record(result[0]) : undefined;
    const count = record(body.pagination)?.totalResult;
    if (
      (count !== 1 && count !== "1") ||
      only?.id !== expectedKey ||
      only.userId !== subject ||
      only.organizationId !== this.options.organizationId
    ) {
      throw new HeimdallError("unauthenticated");
    }
    if (only.expirationDate === undefined && !this.options.requireKeyExpiry) return undefined;
    if (typeof only.expirationDate !== "string") throw new HeimdallError("unauthenticated");
    const expiresAt = Date.parse(only.expirationDate);
    if (!(expiresAt > Date.now())) throw new HeimdallError("unauthenticated");
    return expiresAt;
  }

  async exchange(
    signed: string,
    attempt: Assertion,
    signal: AbortSignal,
  ): Promise<ProviderEvidence> {
    const response = await this.#request(
      this.metadata.token_endpoint,
      {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
          assertion: signed,
          scope: `openid urn:zitadel:iam:org:project:id:${this.options.audience}:aud`,
        }),
      },
      signal,
      [200, 400, 401],
    );
    if (response.status !== 200) throw new HeimdallError("unauthenticated");
    const token = response.body.access_token;
    if (
      !ascii(token, 16384) ||
      response.body.refresh_token !== undefined ||
      typeof response.body.token_type !== "string" ||
      response.body.token_type.toLowerCase() !== "bearer"
    )
      throw new HeimdallError("unauthenticated");
    const verified = await this.verifier.verify(token, signal);
    if (verified.subject !== attempt.subject) throw new HeimdallError("unauthenticated");
    const tokenAudiences = audiences(decodeJwt(token).aud);
    const { clientId, clientSecret } = this.options.introspection;
    const basic = Buffer.from(formEncode(clientId) + ":" + formEncode(clientSecret)).toString(
      "base64",
    );
    const { body: status } = await this.#request(
      this.metadata.introspection_endpoint,
      {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/x-www-form-urlencoded",
          authorization: "Basic " + basic,
        },
        body: new URLSearchParams({ token }),
      },
      signal,
    );
    const reported = audiences(status.aud);
    if (
      status.active !== true ||
      status.iss !== this.issuer ||
      status.sub !== attempt.subject ||
      status.exp !== verified.expiresAt / 1000 ||
      !tokenAudiences?.includes(this.options.audience) ||
      !reported ||
      !tokenAudiences.every((audience) => reported.includes(audience))
    )
      throw new HeimdallError("unauthenticated");
    return {
      issuer: this.issuer,
      subject: attempt.subject,
      kind: "machine",
      clientId: attempt.subject,
      audience: tokenAudiences,
      active: true,
      expiresAt: verified.expiresAt,
      source: "machine_assertion",
      flowDigest: attempt.flowDigest,
      keyId: attempt.keyId,
      proofId: attempt.proofId,
    };
  }

  async isDisabled(subject: string, signal: AbortSignal) {
    const { state } = await this.#machineState(subject, signal);
    return state === "disabled" || state === "missing";
  }

  async deactivate(subject: string, signal: AbortSignal) {
    await this.#management("/v2/users/" + subject + "/deactivate", signal, [200], {});
  }
}
