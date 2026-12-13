import { boundedResponse } from "../cancellation.js";
import { createTokenEndpoint } from "../browser-oidc.js";
import { validateEndpoint, validClientId } from "../endpoints.js";
import { checkCancellation, HeimdallError } from "../errors.js";
import { discoverOIDC } from "../oidc-discovery.js";
import { TokenVerifier } from "../token-verifier.js";
import { zitadelFederation } from "../zitadel-federation.js";
import { emailDomain, id, timestamp } from "./enrollment.js";
import {
  ascii,
  callback,
  checkRegistration,
  invalid,
  one,
  refused,
  unavailable,
} from "./transport.js";
import type { ClientRegistration, Provider } from "./types.js";

type Config = {
  issuer: string;
  audience: string;
  transportProfile?: "production" | "loopback";
  clients: readonly ClientRegistration[];
  loginCredential: string;
  introspection: { clientId: string; clientSecret: string };
  zitadelAPIAudience: string;
  federationCallbackUri?: string;
  registration?: { organizationId: string; verificationURL: string };
  recovery?: { organizationId: string; resetURL: string };
};
type User = {
  userId?: string;
  preferredLoginName?: string;
  loginNames?: string[];
  details?: { resourceOwner?: string };
  state?: string;
  human?: { email?: { email?: string; isVerified?: boolean }; passwordChangeRequired?: boolean };
  machine?: unknown;
};
type ActiveHuman = User & { details: { resourceOwner: string }; human: NonNullable<User["human"]> };

function activeHuman(user: User | undefined, subject: string): user is ActiveHuman {
  return (
    user?.userId === subject &&
    user.state === "USER_STATE_ACTIVE" &&
    user.machine === undefined &&
    user.human !== null &&
    typeof user.human === "object" &&
    !Array.isArray(user.human) &&
    id(user.details?.resourceOwner)
  );
}

function verifiedEmail(user: ActiveHuman) {
  const email = user.human.email;
  return email?.isVerified === true && emailDomain(email.email) ? email.email : undefined;
}
type Session = {
  id?: string;
  expirationDate?: string;
  factors?: {
    user?: { id?: string; organizationId?: string };
    password?: { verifiedAt?: string };
    intent?: { verifiedAt?: string };
  };
};
const redirects = [302, 303, 307, 308];
const form = (value: string) => new URLSearchParams({ v: value }).toString().slice(2);
const sameClient = (a: ClientRegistration, b: ClientRegistration) =>
  a.clientId === b.clientId &&
  a.profile === b.profile &&
  a.redirectUri === b.redirectUri &&
  a.clientSecret === b.clientSecret;

async function readJSON<T>(response: Response, signal: AbortSignal): Promise<T> {
  const reader = response.body?.getReader();
  if (!reader) throw unavailable();
  try {
    const parts: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 65536) throw unavailable();
      parts.push(value);
    }
    checkCancellation(signal);
    const raw = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(parts));
    const result = JSON.parse(raw, (key, value: unknown) => {
      if (!key.isWellFormed() || (typeof value === "string" && !value.isWellFormed()))
        throw unavailable();
      return value;
    }) as T;
    if (!result || typeof result !== "object" || Array.isArray(result)) throw unavailable();
    return result;
  } catch {
    checkCancellation(signal);
    throw unavailable();
  } finally {
    await reader.cancel();
  }
}

type ZitadelProvider = Provider & {
  activeParticipant(subject: string, signal: AbortSignal): Promise<boolean>;
  checkSession(
    sessionId: string,
    subject: string,
    verifiedAt: number,
    enterprise: boolean,
    signal: AbortSignal,
  ): Promise<void>;
};

export async function createZitadelSignInProvider(
  config: Config,
  caller?: AbortSignal,
): Promise<ZitadelProvider> {
  const {
    issuer,
    audience,
    transportProfile = "production",
    clients,
    loginCredential,
    zitadelAPIAudience,
    federationCallbackUri,
  } = config;
  const registration = config.registration && { ...config.registration };
  const recovery = config.recovery && { ...config.recovery };
  validateEndpoint(issuer, transportProfile);
  if (
    new URL(issuer).origin !== issuer ||
    !id(audience) ||
    !id(zitadelAPIAudience) ||
    !ascii(loginCredential, 4096) ||
    !validClientId(config.introspection?.clientId) ||
    !ascii(config.introspection.clientSecret, 4096) ||
    !Array.isArray(clients) ||
    !clients.length
  )
    throw invalid();
  if (federationCallbackUri !== undefined)
    validateEndpoint(federationCallbackUri, transportProfile);
  if (registration !== undefined) {
    if (!id(registration.organizationId)) throw invalid();
    validateEndpoint(registration.verificationURL, transportProfile);
  }
  if (recovery !== undefined) {
    if (!id(recovery.organizationId)) throw invalid();
    validateEndpoint(recovery.resetURL, transportProfile);
  }
  const metadata = await discoverOIDC(issuer, transportProfile, caller);
  const verifier = new TokenVerifier({
    issuer,
    audience,
    profile: transportProfile,
    jwksUri: metadata.jwks_uri,
  });
  const endpoints = new Map(
    clients.map((input) => {
      checkRegistration(input, transportProfile === "loopback");
      return [
        input.clientId,
        {
          client: Object.freeze({ ...input }),
          tokens: createTokenEndpoint(metadata.token_endpoint, input.clientId, input.clientSecret),
        },
      ];
    }),
  );
  if (endpoints.size !== clients.length) throw invalid();
  // ZITADEL adds all applications in this project's audience. Only exact
  // deployment-owned registrations may appear alongside the authorized party.
  const registeredAudiences = [...endpoints.keys(), config.introspection.clientId];
  const introspection =
    "Basic " +
    Buffer.from(
      form(config.introspection.clientId) + ":" + form(config.introspection.clientSecret),
    ).toString("base64");

  async function request(target: URL, init: RequestInit, signal: AbortSignal) {
    if (target.origin !== issuer || target.username || target.password || target.hash)
      throw unavailable();
    const operation = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
    try {
      const response = await boundedResponse(
        (signal) => fetch(target, { ...init, signal, redirect: "manual" }),
        operation,
      );
      checkCancellation(operation);
      return { response, operation };
    } catch {
      checkCancellation(operation);
      throw unavailable();
    }
  }

  async function json<T>(
    path: string,
    signal: AbortSignal,
    body?: object,
    credential = loginCredential,
  ): Promise<T> {
    const { response, operation } = await request(
      new URL(path, issuer),
      {
        headers: {
          authorization: "Bearer " + credential,
          "content-type": "application/json",
          accept: "application/json",
        },
        ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
      },
      signal,
    );
    if (response.status !== 200 && response.status !== 201) {
      await response.body?.cancel();
      if ([400, 401, 404, 409].includes(response.status)) throw refused();
      throw unavailable();
    }
    return readJSON<T>(response, operation);
  }

  async function redirect(u: URL, signal: AbortSignal) {
    const { response } = await request(u, {}, signal);
    await response.body?.cancel();
    const location = response.headers.get("location");
    if (!redirects.includes(response.status) || !ascii(location, 16384)) throw unavailable();
    const redirect = URL.parse(location, u);
    if (!redirect || redirect.username || redirect.password || redirect.hash) throw unavailable();
    return redirect;
  }

  async function loginSettings(organizationId: string, signal: AbortSignal) {
    if (!id(organizationId)) throw unavailable();
    const { settings } = await json<{
      settings?: {
        allowUsernamePassword?: boolean;
        allowLocalAuthentication?: boolean;
        allowRegister?: boolean;
        allowExternalIdp?: boolean;
        forceMfa?: boolean;
        forceMfaLocalOnly?: boolean;
        hidePasswordReset?: boolean;
      };
    }>(`/v2/settings/login?ctx.orgId=${organizationId}`, signal);
    if (
      !settings ||
      typeof settings !== "object" ||
      Array.isArray(settings) ||
      [
        settings.forceMfa,
        settings.forceMfaLocalOnly,
        settings.allowUsernamePassword,
        settings.allowLocalAuthentication,
        settings.allowRegister,
        settings.allowExternalIdp,
        settings.hidePasswordReset,
      ].some((flag) => flag !== undefined && typeof flag !== "boolean")
    )
      throw unavailable();
    if (settings.forceMfa === true) throw refused();
    return settings;
  }

  async function allowPassword(organizationId: string, signal: AbortSignal) {
    const settings = await loginSettings(organizationId, signal);
    if (
      settings.allowUsernamePassword !== true ||
      settings.allowLocalAuthentication === false ||
      settings.forceMfaLocalOnly === true
    )
      throw refused();
    return settings;
  }

  async function productCallback(
    authRequest: string,
    sessionId: string,
    sessionToken: string,
    client: ClientRegistration,
    state: string,
    signal: AbortSignal,
  ) {
    const result = await json<{ callbackUrl?: string }>(
      `/v2/oidc/auth_requests/${authRequest}`,
      signal,
      { session: { sessionId, sessionToken } },
    );
    if (!ascii(result.callbackUrl, 16384)) throw unavailable();
    let location = URL.parse(result.callbackUrl);
    for (
      let hops = 0;
      location &&
      location.origin === issuer &&
      location.href.split("?")[0] !== client.redirectUri &&
      hops < 4;
      hops++
    )
      location = await redirect(location, signal);
    if (!location) throw unavailable();
    const code = one(callback(location.href, client.redirectUri, state, issuer), "code");
    if (!ascii(code, 4096)) throw refused();
    return location.href;
  }

  async function findRecoveryUser(identifier: string, organizationId: string, signal: AbortSignal) {
    const query = emailDomain(identifier)
      ? {
          orQuery: {
            queries: [
              {
                emailQuery: {
                  emailAddress: identifier,
                  method: "TEXT_QUERY_METHOD_EQUALS_IGNORE_CASE",
                },
              },
              {
                loginNameQuery: {
                  loginName: identifier,
                  method: "TEXT_QUERY_METHOD_EQUALS_IGNORE_CASE",
                },
              },
            ],
          },
        }
      : {
          loginNameQuery: { loginName: identifier, method: "TEXT_QUERY_METHOD_EQUALS_IGNORE_CASE" },
        };
    const found = await json<{ result?: User[] }>("/v2/users", signal, {
      query: { limit: 2 },
      queries: [{ organizationIdQuery: { organizationId } }, query],
    });
    if (!Array.isArray(found.result) || found.result.length !== 1) return;
    const user = found.result[0];
    if (
      !id(user?.userId) ||
      !activeHuman(user, user.userId) ||
      user.details.resourceOwner !== organizationId
    )
      return;
    const email = verifiedEmail(user);
    if (!email) return;
    const candidates = [email, user.preferredLoginName, ...(user.loginNames ?? [])];
    if (
      candidates.some(
        (value) => typeof value === "string" && value.toLowerCase() === identifier.toLowerCase(),
      )
    )
      return user.userId;
  }

  return Object.freeze({
    async activeParticipant(subject, signal) {
      if (!id(subject) || subject.startsWith("heimdall_agent_")) return false;
      const { response, operation } = await request(
        new URL("/v2/users/" + subject, issuer),
        { headers: { authorization: "Bearer " + loginCredential, accept: "application/json" } },
        signal,
      );
      if (response.status !== 200) {
        await response.body?.cancel();
        if (response.status === 404) return false;
        throw unavailable();
      }
      const { user } = await readJSON<{ user?: User }>(response, operation);
      if (!user || user.userId !== subject || !user.state) throw unavailable();
      return activeHuman(user, subject) && user.human.passwordChangeRequired !== true;
    },
    async checkSession(sessionId, subject, verifiedAt, enterprise, signal) {
      if (!id(sessionId) || !id(subject) || !timestamp(verifiedAt)) throw refused();
      const { response, operation } = await request(
        new URL("/v2/sessions/" + sessionId, issuer),
        { headers: { authorization: "Bearer " + loginCredential, accept: "application/json" } },
        signal,
      );
      if (response.status !== 200) {
        await response.body?.cancel();
        if (response.status === 404) throw refused();
        throw unavailable();
      }
      const { session } = await readJSON<{ session?: Session }>(response, operation);
      if (
        !session?.id ||
        !session.factors?.user?.id ||
        (session.expirationDate !== undefined && !timestamp(Date.parse(session.expirationDate)))
      )
        throw unavailable();
      const factors = session?.factors;
      const factor = enterprise ? factors?.intent : factors?.password;
      if (
        session?.id !== sessionId ||
        factors?.user?.id !== subject ||
        (enterprise ? factors?.password : factors?.intent) !== undefined ||
        Date.parse(factor?.verifiedAt ?? "") !== verifiedAt ||
        (session.expirationDate !== undefined && !(Date.parse(session.expirationDate) > Date.now()))
      )
        throw refused();
    },
    supportsRegistration: registration !== undefined,
    supportsRecovery: recovery !== undefined,
    supportsFederation: federationCallbackUri !== undefined,
    authorizationUrl(client, { state, nonce, challenge, organizationId }) {
      const enrolled = endpoints.get(client.clientId);
      if (!enrolled || !sameClient(enrolled.client, client)) throw invalid();
      const target = new URL(metadata.authorization_endpoint);
      target.search = new URLSearchParams({
        client_id: client.clientId,
        redirect_uri: client.redirectUri,
        response_type: "code",
        state,
        nonce,
        code_challenge: challenge,
        code_challenge_method: "S256",
        scope:
          `openid profile email offline_access urn:zitadel:iam:org:project:id:${audience}:aud urn:zitadel:iam:org:project:id:zitadel:aud` +
          (organizationId === undefined ? "" : ` urn:zitadel:iam:org:id:${organizationId}`),
      }).toString();
      return target.href;
    },

    async password(
      { authorizationUrl, client, identifier, subject, password, state, organizationId },
      signal,
    ) {
      const login = await redirect(new URL(authorizationUrl), signal);
      const requestId = one(login.searchParams, "authRequest");
      if (!id(requestId, 200) || !requestId.startsWith("V2_")) throw unavailable();
      const created = await json<{ sessionId?: string; sessionToken?: string }>(
        "/v2/sessions",
        signal,
        {
          checks: {
            user: subject === undefined ? { loginName: identifier } : { userId: subject },
            password: { password },
          },
          lifetime: "3600s",
        },
      );
      const { sessionId, sessionToken } = created;
      if (!id(sessionId) || !ascii(sessionToken, 500)) throw unavailable();
      const { session } = await json<{ session?: Session }>(`/v2/sessions/${sessionId}`, signal);
      const factors = session?.factors;
      const identity = factors?.user?.id;
      const organization = factors?.user?.organizationId;
      const verifiedAt = Date.parse(factors?.password?.verifiedAt ?? "");
      if (
        session?.id !== sessionId ||
        !id(identity) ||
        !id(organization) ||
        !timestamp(verifiedAt) ||
        factors?.intent !== undefined ||
        (subject !== undefined && identity !== subject) ||
        (organizationId !== undefined && organizationId !== organization)
      )
        throw refused();
      await allowPassword(organization, signal);
      const { user } = await json<{ user?: User }>(`/v2/users/${identity}`, signal);
      if (
        !activeHuman(user, identity) ||
        user.details.resourceOwner !== organization ||
        (user.human.passwordChangeRequired !== undefined &&
          user.human.passwordChangeRequired !== false) ||
        (organization === registration?.organizationId && !verifiedEmail(user))
      )
        throw refused();
      const { authMethodTypes } = await json<{ authMethodTypes?: string[] }>(
        `/v2/users/${identity}/authentication_methods`,
        signal,
      );
      if (
        !Array.isArray(authMethodTypes) ||
        authMethodTypes.some(
          (type) =>
            ![
              "AUTHENTICATION_METHOD_TYPE_PASSWORD",
              "AUTHENTICATION_METHOD_TYPE_IDP",
              "AUTHENTICATION_METHOD_TYPE_PASSKEY",
            ].includes(type),
        )
      )
        throw refused();
      const url = await productCallback(requestId, sessionId, sessionToken, client, state, signal);
      return { url, session: { subject: identity, sessionId, verifiedAt } };
    },

    async startFederation({ authorizationUrl, state, policy }, signal) {
      if (!federationCallbackUri) throw unavailable();
      const settings = await loginSettings(policy.organizationId, signal);
      if (settings.allowExternalIdp !== true) throw refused();
      const success = new URL(federationCallbackUri);
      success.searchParams.set("state", state);
      return zitadelFederation(issuer, loginCredential, signal).start(
        authorizationUrl,
        success.href,
        policy,
      );
    },

    async finishFederation(
      { authRequestId, intentId, state, callbackUrl, policy, client },
      signal,
    ) {
      if (!federationCallbackUri) throw unavailable();
      const params = callback(callbackUrl, federationCallbackUri, state, issuer);
      const id = one(params, "id");
      const token = one(params, "token");
      if (id !== intentId || !ascii(token, 500)) throw refused();
      const settings = await loginSettings(policy.organizationId, signal);
      if (settings.allowExternalIdp !== true) throw refused();
      const result = await zitadelFederation(issuer, loginCredential, signal).finish({
        intentId,
        intentToken: token,
        authRequestId,
        state,
        redirectUri: client.redirectUri,
        policy,
      });
      return {
        url: client.redirectUri + "?" + new URLSearchParams({ code: result.code, state }),
        session: result.federation,
        upstreamSubject: result.upstreamSubject,
      };
    },

    async exchange({ client, code, nonce, verifier: pkce, session }, signal) {
      const enrolled = endpoints.get(client.clientId);
      if (!enrolled || !sameClient(enrolled.client, client)) throw refused();
      const tokens = await enrolled.tokens.exchange(code, client.redirectUri, pkce, signal);
      const identity = await verifier.verifyIDToken(
        tokens.idToken,
        client.clientId,
        nonce,
        tokens.accessToken,
        signal,
        zitadelAPIAudience,
        session,
        registeredAudiences,
      );
      if (!timestamp(identity.authenticatedAt)) throw refused();
      const { authenticatedAt } = identity;
      return {
        identity,
        authenticatedAt,
        accessToken: tokens.accessToken,
        ...(tokens.refreshToken === undefined ? {} : { refreshToken: tokens.refreshToken }),
      };
    },

    async observe(accessToken, clientId, signal) {
      const signed = await verifier.verify(accessToken, signal);
      if (signed.clientId !== clientId || !id(signed.subject)) throw refused();
      const { response, operation } = await request(
        new URL(metadata.introspection_endpoint),
        {
          method: "POST",
          headers: { authorization: introspection, accept: "application/json" },
          body: new URLSearchParams({ token: accessToken, token_type_hint: "access_token" }),
        },
        signal,
      );
      if (response.status !== 200) {
        await response.body?.cancel();
        throw unavailable();
      }
      const live = await readJSON<{
        active?: boolean;
        iss?: string;
        sub?: string;
        client_id?: string;
        exp?: number;
        aud?: string | string[];
      }>(response, operation);
      if (live.active === false) throw refused();
      const observedAudience = typeof live.aud === "string" ? [live.aud] : live.aud;
      if (
        live.active !== true ||
        live.iss !== issuer ||
        live.sub !== signed.subject ||
        live.client_id !== clientId ||
        !timestamp(live.exp) ||
        live.exp * 1000 !== signed.expiresAt ||
        !Array.isArray(observedAudience) ||
        !observedAudience.every((value) => ascii(value, 2048)) ||
        !observedAudience.includes(audience)
      )
        throw refused();
      const { user } = await json<{ user?: User }>(
        `/v2/users/${signed.subject}`,
        signal,
        undefined,
        accessToken,
      );
      if (!activeHuman(user, signed.subject)) throw refused();
      const organizationId = user.details.resourceOwner;
      const email = verifiedEmail(user);
      return {
        kind: "human",
        active: true,
        issuer,
        subject: signed.subject,
        clientId,
        audience: observedAudience,
        expiresAt: signed.expiresAt,
        organizationId,
        ...(email === undefined ? {} : { verifiedEmail: email }),
      };
    },

    async register({ email, givenName, familyName, password }, signal) {
      if (!registration) throw unavailable();
      const settings = await allowPassword(registration.organizationId, signal);
      if (settings.allowRegister !== true) throw refused();
      try {
        const { id: subject } = await json<{ id?: string }>("/v2/users/new", signal, {
          organizationId: registration.organizationId,
          username: email,
          human: {
            profile: { givenName, familyName },
            email: {
              email,
              sendCode: { urlTemplate: registration.verificationURL + "?code={{.Code}}" },
            },
            password: { password, changeRequired: false },
          },
        });
        if (!id(subject)) throw unavailable();
        return subject;
      } catch (error) {
        if (!(error instanceof HeimdallError) || error.code !== "unauthenticated") throw error;
        // An existing account and a new submission have the same next challenge.
        return undefined;
      }
    },

    async verifyEmail(subject, code, signal) {
      if (!registration || !id(subject)) throw refused();
      const settings = await allowPassword(registration.organizationId, signal);
      if (settings.allowRegister !== true) throw refused();
      await json(`/v2/users/${subject}/email/verify`, signal, { verificationCode: code });
    },

    async startRecovery(identifier, signal) {
      if (!recovery) throw unavailable();
      if ((await allowPassword(recovery.organizationId, signal)).hidePasswordReset === true)
        throw refused();
      const subject = await findRecoveryUser(identifier, recovery.organizationId, signal);
      if (!subject) return;
      try {
        await json(`/v2/users/${subject}/password_reset`, signal, {
          sendLink: {
            notificationType: "NOTIFICATION_TYPE_Email",
            urlTemplate: recovery.resetURL + "?code={{.Code}}",
          },
        });
        return subject;
      } catch (error) {
        if (!(error instanceof HeimdallError) || error.code !== "unauthenticated") throw error;
        return undefined;
      }
    },

    async finishRecovery(subject, code, password, signal) {
      if (!recovery || !id(subject)) throw refused();
      if ((await allowPassword(recovery.organizationId, signal)).hidePasswordReset === true)
        throw refused();
      const { user } = await json<{ user?: User }>(`/v2/users/${subject}`, signal);
      if (
        !activeHuman(user, subject) ||
        user.details.resourceOwner !== recovery.organizationId ||
        !verifiedEmail(user)
      )
        throw refused();
      await json(`/v2/users/${subject}/password`, signal, {
        verificationCode: code,
        newPassword: { password, changeRequired: false },
      });
    },
  } satisfies ZitadelProvider);
}
