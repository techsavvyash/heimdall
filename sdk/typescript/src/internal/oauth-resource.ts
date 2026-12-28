import { createHash } from "node:crypto";
import type { Catalog, ClientRegistry } from "./execution/client-policy.js";
import type { SessionCredential } from "./identity-runtime/types.js";
import { checkCancellation, HeimdallError } from "./errors.js";
import { OAuthTokenVerifier, type OAuthTokenConfig } from "./oauth-token-verifier.js";
import { applicationScope } from "./scopes.js";
import { ascii, secretBytes } from "./sign-in/transport.js";

export type OAuthAuthorizationServer = Readonly<{
  issuer: string;
  jwksUri?: string;
  introspectionEndpoint: string;
  clientId: string;
  clientSecret(signal: AbortSignal): Promise<string>;
}>;

export type OAuthResourceClient = Readonly<{
  clientId: string;
  sessionClientId: string;
  /** Each allowed tenant permission maps to one required application scope. */
  permissions: Readonly<Record<string, string>>;
}>;

export type OAuthGrant = Readonly<{
  productId: string;
  environment: string;
  issuer: string;
  resource: string;
  clientId: string;
  subject: string;
  /** Empty when the opaque grant has no token identifier. */
  tokenId: string;
  /** Lowercase SHA-256 hex of the exact bearer. No raw token is given to the lookup. */
  tokenDigest: string;
  sessionIssuer: string;
  sessionClientId: string;
}>;

export type OAuthSessionLink = SessionCredential &
  Readonly<{
    /** The independently authenticated local human subject. */
    subject: string;
    workspaceId: string;
  }>;

export type OAuthResourceOptions = Readonly<{
  resource: string;
  /** Defaults to RFC 9068. Opaque mode requires access-token-only introspection. */
  format?: "jwt" | "opaque";
  /** Defaults to the discovered sign-in issuer and its introspection credentials. */
  authorizationServer?: OAuthAuthorizationServer;
  clients: readonly OAuthResourceClient[];
  /** Resolve the exact consent record. Return null on missing or revoked consent. */
  resolveSession(grant: OAuthGrant, signal: AbortSignal): Promise<OAuthSessionLink | null>;
}>;

export type OAuthCredential = Readonly<{ resource: string; accessToken: string }>;
export type OAuthContext = Readonly<{
  issuer: string;
  resource: string;
  clientId: string;
  workspaceId: string;
  grantedScopes: readonly string[];
}>;

export type OAuthAuthorization = Readonly<{
  link: OAuthSessionLink;
  context: OAuthContext;
  expiresAt: number;
  permissions: ReadonlyMap<string, string>;
  recheck(signal: AbortSignal): Promise<void>;
}>;

const invalid = (): never => {
  throw new HeimdallError("invalid_argument");
};
const denied = (): never => {
  throw new HeimdallError("unauthenticated");
};

export function captureOAuth(
  input: OAuthResourceOptions | undefined,
  registry: ClientRegistry | undefined,
  known: Catalog,
) {
  if (input === undefined) return;
  if (
    !registry ||
    typeof input?.resolveSession !== "function" ||
    !Array.isArray(input.clients) ||
    input.clients.length < 1 ||
    input.clients.length > 128
  )
    return invalid();

  const clients = new Map<
    string,
    { sessionClientId: string; permissions: ReadonlyMap<string, string> }
  >();
  for (const entry of input.clients as readonly OAuthResourceClient[]) {
    if (
      !entry ||
      !ascii(entry.clientId, 512) ||
      clients.has(entry.clientId) ||
      !registry.accepts(entry.sessionClientId, "human", "independent") ||
      !entry.permissions ||
      typeof entry.permissions !== "object" ||
      Array.isArray(entry.permissions)
    )
      return invalid();
    const permissions = new Map(Object.entries(entry.permissions));
    if (!permissions.size || permissions.size > 1024) return invalid();
    for (const [permission, scope] of permissions) {
      if (!known(permission) || !applicationScope(scope)) return invalid();
    }
    clients.set(entry.clientId, { sessionClientId: entry.sessionClientId, permissions });
  }
  const { resource, format = "jwt", authorizationServer } = input;
  if (authorizationServer !== undefined && typeof authorizationServer?.clientSecret !== "function")
    return invalid();
  const pinned = authorizationServer && {
    ...authorizationServer,
    clientSecret: authorizationServer.clientSecret.bind(authorizationServer),
  };
  const resolve = input.resolveSession.bind(input);

  async function lookup(key: OAuthGrant, signal: AbortSignal): Promise<OAuthSessionLink> {
    let link: OAuthSessionLink | null;
    try {
      link = await resolve(key, signal);
    } catch {
      checkCancellation(signal);
      throw new HeimdallError("unavailable");
    }
    checkCancellation(signal);
    if (!link) return denied();
    const { clientId, handle, subject, workspaceId } = link;
    if (
      clientId !== key.sessionClientId ||
      !secretBytes(handle) ||
      typeof workspaceId !== "string" ||
      !/^[A-Za-z0-9_-]{1,128}(?![\s\S])/.test(workspaceId) ||
      typeof subject !== "string" ||
      !subject ||
      (key.issuer === key.sessionIssuer && subject !== key.subject)
    )
      return denied();
    return Object.freeze({ clientId, handle, subject, workspaceId });
  }

  return (
    deployment: { productId: string; environment: string; profile: OAuthTokenConfig["profile"] },
    defaults: OAuthAuthorizationServer,
    lifetime?: AbortSignal,
  ) => {
    const server = pinned ?? defaults;
    const tokens = new OAuthTokenVerifier(
      {
        ...server,
        resource,
        format,
        profile: deployment.profile,
        jwksUri: server.jwksUri ?? "",
      },
      Date.now,
      lifetime,
    );
    return async (
      credential: OAuthCredential,
      signal: AbortSignal,
    ): Promise<OAuthAuthorization> => {
      if (credential?.resource !== resource) return denied();
      const raw = credential.accessToken;
      const proof = await tokens.verify(raw, signal);
      const client = clients.get(proof.clientId);
      if (!client) return denied();
      const key: OAuthGrant = Object.freeze({
        productId: deployment.productId,
        environment: deployment.environment,
        issuer: server.issuer,
        resource,
        clientId: proof.clientId,
        subject: proof.subject,
        sessionIssuer: defaults.issuer,
        sessionClientId: client.sessionClientId,
        tokenId: proof.tokenId,
        tokenDigest: createHash("sha256").update(raw).digest("hex"),
      });
      const link = await lookup(key, signal);
      return {
        link,
        permissions: client.permissions,
        expiresAt: proof.expiresAt,
        context: Object.freeze({
          issuer: key.issuer,
          resource,
          clientId: key.clientId,
          workspaceId: link.workspaceId,
          grantedScopes: Object.freeze([...proof.grantedScopes]),
        }),
        async recheck(operation) {
          const fresh = await tokens.verify(raw, operation);
          if (
            fresh.subject !== key.subject ||
            fresh.clientId !== key.clientId ||
            fresh.tokenId !== key.tokenId ||
            fresh.expiresAt !== proof.expiresAt ||
            fresh.grantedScopes.length !== proof.grantedScopes.length ||
            fresh.grantedScopes.some((scope, i) => scope !== proof.grantedScopes[i])
          )
            return denied();
          const current = await lookup(key, operation);
          if (
            current.subject !== link.subject ||
            current.clientId !== link.clientId ||
            current.handle !== link.handle ||
            current.workspaceId !== link.workspaceId
          )
            return denied();
        },
      };
    };
  };
}
