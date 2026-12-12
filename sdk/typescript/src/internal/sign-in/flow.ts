import { timingSafeEqual } from "node:crypto";
import { checkCancellation, HeimdallError, redactError } from "../errors.js";
import { validateEndpoint } from "../endpoints.js";
import { validateEnterpriseEvidence } from "../enterprise-evidence.js";
import type { EnterpriseEvidence } from "../enterprise-evidence.js";
import type { BindingScope } from "../binding.js";
import {
  digest,
  emailDomain,
  evaluateEnrollment,
  id,
  normalizePolicy,
  timestamp,
} from "./enrollment.js";
import { seal, unseal } from "./seal.js";
import type { FlowState } from "./seal.js";
import {
  ascii,
  callback,
  checkRegistration,
  freshSecret,
  invalid,
  isVerifier,
  one,
  pkce,
  refused,
  secretBytes,
  text,
  unavailable,
} from "./transport.js";
import type {
  Admission,
  AdvanceInput,
  AdvanceResult,
  BeginInput,
  ClientRegistration,
  Dependencies,
  FlowKey,
  ObservedAccess,
  PolicyScope,
  Progress,
  SignInPolicy,
  Step,
} from "./types.js";

type Config = Omit<BindingScope, "clientId"> & {
  clients: readonly ClientRegistration[];
  flowKey: Uint8Array;
  flowLifetimeMs?: number;
  transportProfile?: "production" | "loopback";
};
type Resolved = ReturnType<typeof normalizePolicy>["policy"];
type Turn = {
  key: FlowKey;
  expiresAt: number;
  state: FlowState;
  scope: PolicyScope;
  client: ClientRegistration;
  policy: Resolved;
  signal: AbortSignal;
};
const forbidden = () => new HeimdallError("forbidden");

function protect(error: unknown): never {
  throw error instanceof HeimdallError ? redactError(error) : unavailable();
}

export class SignIn<T> {
  readonly #scope: Omit<BindingScope, "clientId">;
  readonly #key: Buffer;
  readonly #clients = new Map<string, ClientRegistration>();
  readonly #lifetime: number;

  constructor(
    config: Config,
    private readonly deps: Dependencies<T>,
    private readonly now = Date.now,
  ) {
    const {
      productId,
      environment,
      issuer,
      audience,
      clients,
      flowKey,
      flowLifetimeMs = 300000,
      transportProfile = "production",
    } = config;
    if (
      !id(productId, 64) ||
      !id(environment, 64) ||
      !id(audience) ||
      !ascii(issuer, 2048) ||
      !(flowKey instanceof Uint8Array) ||
      flowKey.length !== 32 ||
      !flowKey.some(Boolean) ||
      !timestamp(flowLifetimeMs) ||
      flowLifetimeMs > 300000 ||
      !Array.isArray(clients) ||
      clients.length === 0 ||
      typeof deps?.auditEnrollment !== "function" ||
      typeof deps.policy !== "function" ||
      typeof deps.beginBinding !== "function" ||
      typeof deps.complete !== "function" ||
      !deps.provider ||
      !deps.store
    )
      throw invalid();
    validateEndpoint(issuer, transportProfile);
    if (new URL(issuer).origin !== issuer) throw invalid();
    this.#scope = Object.freeze({ productId, environment, issuer, audience });
    this.#key = Buffer.from(flowKey);
    this.#lifetime = flowLifetimeMs;
    for (const client of clients) {
      checkRegistration(client, transportProfile === "loopback");
      if (this.#clients.has(client.clientId)) throw invalid();
      this.#clients.set(client.clientId, Object.freeze({ ...client }));
    }
  }

  async #policy(scope: PolicyScope, signal: AbortSignal) {
    checkCancellation(signal);
    const resolved = normalizePolicy(await this.deps.policy(scope, signal), scope.workspaceId);
    checkCancellation(signal);
    return resolved;
  }

  async begin(input: BeginInput, signal: AbortSignal): Promise<Progress> {
    try {
      const operation = AbortSignal.any([signal, AbortSignal.timeout(25000)]);
      checkCancellation(operation);
      const client = this.#clients.get(input?.clientId);
      const browser = secretBytes(input?.browserBinding);
      if (
        !client ||
        !browser ||
        !["sign-in", "enroll", "recover"].includes(input.intent) ||
        (input.workspaceId !== undefined && !id(input.workspaceId)) ||
        (input.invitationRef !== undefined &&
          (!ascii(input.invitationRef, 512) || input.intent !== "enroll"))
      )
        throw invalid();
      const { intent, workspaceId, invitationRef } = input;
      const bindingScope = { ...this.#scope, clientId: client.clientId };
      const scope = Object.freeze({
        ...bindingScope,
        intent,
        ...(workspaceId === undefined ? {} : { workspaceId }),
      });
      const { policy, stamp } = await this.#policy(scope, operation);
      const method = input.method ?? (policy.sso ? "sso" : "password");
      let step: Step;
      if (policy.sso) {
        if (method !== "sso" || !policy.methods.includes("sso") || intent === "recover")
          throw forbidden();
        if (!this.deps.provider.supportsFederation) throw unavailable();
        step = "federation";
      } else {
        if (!policy.methods.includes("password")) throw forbidden();
        if (
          method === "register" &&
          intent === "enroll" &&
          policy.enrollment.kind === "public" &&
          policy.allowRegistration
        ) {
          if (!this.deps.provider.supportsRegistration) throw unavailable();
          step = "registration";
        } else if (method === "password" && intent !== "recover") {
          step = "password";
        } else if (
          method === "password" &&
          policy.allowRecovery &&
          policy.enrollment.kind === "public"
        ) {
          if (!this.deps.provider.supportsRecovery) throw unavailable();
          step = "recovery";
        } else {
          throw forbidden();
        }
      }
      if (
        (policy.enrollment.kind === "invitation-only" && intent === "enroll") !==
        (invitationRef !== undefined)
      )
        throw forbidden();
      const browserClient = client.profile === "browser";
      if (
        intent === "recover"
          ? input.codeChallenge !== undefined
          : browserClient
            ? input.codeChallenge !== undefined
            : !secretBytes(input.codeChallenge)
      )
        throw invalid();
      const expiresAt = this.now() + this.#lifetime;
      // Begin the cutoff-bound flow before any provider calls. Recovery cannot issue a family.
      const { flow } =
        intent === "recover"
          ? { flow: freshSecret() }
          : await this.deps.beginBinding(bindingScope, operation);
      const flowBytes = secretBytes(flow);
      if (!flowBytes) throw unavailable();
      checkCancellation(operation);
      const state = freshSecret();
      const verifier = browserClient ? freshSecret() : undefined;
      const challenge = verifier ? pkce(verifier) : (input.codeChallenge ?? "");
      const payload: FlowState = {
        version: 1,
        intent,
        method,
        flow,
        state,
        challenge,
        policyStamp: stamp,
        ...(verifier === undefined ? {} : { verifier }),
        ...(workspaceId === undefined ? {} : { workspaceId }),
        ...(invitationRef === undefined ? {} : { invitationRef }),
      };
      let redirect: string | undefined;
      if (step === "federation" && policy.sso) {
        const result = await this.deps.provider.startFederation(
          {
            authorizationUrl: this.#authorization(client, payload, policy),
            state,
            policy: policy.sso,
          },
          operation,
        );
        const { authRequestId, intentId, authorizationUrl } = result;
        Object.assign(payload, { authRequestId, intentId, authorizationUrl });
        redirect = authorizationUrl;
      }
      checkCancellation(operation);
      if (this.now() >= expiresAt) throw refused();
      const ref = freshSecret();
      const key = {
        scope: bindingScope,
        refDigest: digest(secretBytes(ref)!),
        browserDigest: digest(browser),
      };
      await this.deps.store.start(key, seal(this.#key, key, step, expiresAt, payload), operation);
      checkCancellation(operation);
      return this.#progress(step, ref, expiresAt, redirect);
    } catch (error) {
      return protect(error);
    }
  }

  async advance(input: AdvanceInput, signal: AbortSignal): Promise<AdvanceResult<T>> {
    try {
      const operation = AbortSignal.any([signal, AbortSignal.timeout(25000)]);
      checkCancellation(operation);
      const client = this.#clients.get(input?.clientId);
      const ref = secretBytes(input?.ref);
      const browser = secretBytes(input?.browserBinding);
      if (!client || !ref || !browser) throw refused();
      const bindingScope = { ...this.#scope, clientId: client.clientId };
      const key = { scope: bindingScope, refDigest: digest(ref), browserDigest: digest(browser) };
      if (input.step === "cancel") {
        await this.deps.store.cancel(key, operation);
        checkCancellation(operation);
        return { kind: "cancelled" };
      }
      if (
        ![
          "password",
          "registration",
          "verify_email",
          "recovery",
          "reset_password",
          "federation",
          "callback",
        ].includes(input.step)
      )
        throw invalid();
      const record = await this.deps.store.claim(key, input.step, operation);
      if (record.step !== input.step || record.expiresAt <= this.now()) throw refused();
      const state = unseal(this.#key, key, record);
      const scope = Object.freeze({
        ...bindingScope,
        intent: state.intent,
        ...(state.workspaceId === undefined ? {} : { workspaceId: state.workspaceId }),
      });
      const { policy, stamp } = await this.#policy(scope, operation);
      if (stamp !== state.policyStamp || (policy.sso && state.method !== "sso")) throw refused();
      const turn: Turn = {
        key,
        expiresAt: record.expiresAt,
        state,
        scope,
        client,
        policy,
        signal: operation,
      };
      return await this.#run(turn, input);
    } catch (error) {
      return protect(error);
    }
  }

  #progress(step: Step, ref: string, expiresAt: number, url?: string): Progress {
    if (step === "federation" || step === "callback") {
      if (!url) throw unavailable();
      return { kind: "redirect", step, ref, expiresAt, url };
    }
    return { kind: "challenge", step, ref, expiresAt };
  }

  #fresh(turn: Turn) {
    checkCancellation(turn.signal);
    if (this.now() >= turn.expiresAt) throw refused();
  }

  async #next(turn: Turn, step: Step, url?: string) {
    this.#fresh(turn);
    const ref = freshSecret();
    const key = { ...turn.key, refDigest: digest(secretBytes(ref)!) };
    await this.deps.store.settle(
      turn.key,
      { key, step: seal(this.#key, key, step, turn.expiresAt, turn.state) },
      turn.signal,
    );
    this.#fresh(turn);
    return this.#progress(step, ref, turn.expiresAt, url);
  }

  #authorization(client: ClientRegistration, state: FlowState, policy: SignInPolicy) {
    const bytes = secretBytes(state.flow);
    if (!bytes) throw unavailable();
    return this.deps.provider.authorizationUrl(client, {
      state: state.state,
      nonce: digest(bytes),
      challenge: state.challenge,
      ...(policy.organizationId === undefined ? {} : { organizationId: policy.organizationId }),
    });
  }

  async #password(turn: Turn, input: { identifier?: string; subject?: string; password: string }) {
    const { state, client, policy, signal } = turn;
    if (
      !text(input.password, 1024) ||
      (input.subject === undefined && !text(input.identifier, 512))
    )
      throw refused();
    const result = await this.deps.provider.password(
      {
        ...input,
        authorizationUrl: this.#authorization(client, state, policy),
        client,
        state: state.state,
        ...(policy.organizationId === undefined ? {} : { organizationId: policy.organizationId }),
      },
      signal,
    );
    state.session = result.session;
    return this.#callback(turn, result.url);
  }

  #callback(turn: Turn, url: string) {
    const code = one(
      callback(url, turn.client.redirectUri, turn.state.state, turn.scope.issuer),
      "code",
    );
    if (!ascii(code, 4096)) throw refused();
    turn.state.codeDigest = digest(code);
    return this.#next(turn, "callback", url);
  }

  async #run(
    turn: Turn,
    input: Exclude<AdvanceInput, { step: "cancel" }>,
  ): Promise<AdvanceResult<T>> {
    const { state, client, policy, signal } = turn;
    this.#fresh(turn);
    switch (input.step) {
      case "password":
        return this.#password(turn, { identifier: input.identifier, password: input.password });
      case "federation": {
        if (!policy.sso || !state.authRequestId || !state.intentId || !state.authorizationUrl)
          throw refused();
        const result = await this.deps.provider.finishFederation(
          {
            authRequestId: state.authRequestId,
            intentId: state.intentId,
            authorizationUrl: state.authorizationUrl,
            state: state.state,
            callbackUrl: input.callbackUrl,
            policy: policy.sso,
            client,
          },
          signal,
        );
        Object.assign(state, { session: result.session, upstreamSubject: result.upstreamSubject });
        return this.#callback(turn, result.url);
      }
      case "registration": {
        if (
          state.method !== "register" ||
          !emailDomain(input.email) ||
          !text(input.givenName, 128) ||
          !text(input.familyName, 128) ||
          !text(input.password, 1024)
        )
          throw refused();
        const subject = await this.deps.provider.register(input, signal);
        if (subject !== undefined) state.subject = subject;
        return this.#next(turn, "verify_email");
      }
      case "verify_email": {
        if (!id(state.subject) || !ascii(input.code, 512) || !text(input.password, 1024))
          throw refused();
        await this.deps.provider.verifyEmail(state.subject, input.code, signal);
        this.#fresh(turn);
        return this.#password(turn, { subject: state.subject, password: input.password });
      }
      case "recovery": {
        if (!text(input.identifier, 512)) throw refused();
        const subject = await this.deps.provider.startRecovery(input.identifier, signal);
        if (subject !== undefined) state.subject = subject;
        return this.#next(turn, "reset_password");
      }
      case "reset_password": {
        if (!id(state.subject) || !ascii(input.code, 512) || !text(input.password, 1024))
          throw refused();
        await this.deps.provider.finishRecovery(state.subject, input.code, input.password, signal);
        await this.deps.store.settle(turn.key, undefined, signal);
        this.#fresh(turn);
        return { kind: "recovered" };
      }
      case "callback":
        return this.#complete(turn, input);
    }
  }

  async #admission(turn: Turn, access: ObservedAccess): Promise<Admission | undefined> {
    const { scope, policy, state, signal } = turn;
    if (scope.intent !== "enroll" && policy.enrollment.kind !== "scim-only") return;
    let value: Admission | undefined;
    let failure: unknown;
    try {
      value = await evaluateEnrollment(
        this.deps,
        scope,
        access,
        policy,
        state.invitationRef,
        this.now,
        signal,
      );
    } catch (error) {
      failure = error ?? new HeimdallError("unavailable");
    }
    const outcome =
      failure === undefined
        ? "eligible"
        : failure instanceof HeimdallError &&
            (failure.code === "forbidden" || failure.code === "unauthenticated")
          ? "denied"
          : "unavailable";
    try {
      await this.deps.auditEnrollment(
        {
          scope,
          identity: { issuer: access.issuer, subject: access.subject },
          policyRevision: policy.revision,
          policy: policy.enrollment.kind,
          outcome,
        },
        AbortSignal.timeout(5000),
      );
    } catch {
      throw new HeimdallError("audit_unavailable");
    }
    if (failure !== undefined) throw failure;
    return value;
  }

  async #complete(
    turn: Turn,
    input: Extract<AdvanceInput, { step: "callback" }>,
  ): Promise<AdvanceResult<T>> {
    const { state, client, scope, policy, signal } = turn;
    const code = one(
      callback(input.callbackUrl, client.redirectUri, state.state, scope.issuer),
      "code",
    );
    const verifier = client.profile === "browser" ? state.verifier : input.verifier;
    if (
      !ascii(code, 4096) ||
      digest(code) !== state.codeDigest ||
      !isVerifier(verifier) ||
      (client.profile === "browser" && input.verifier !== undefined) ||
      !secretBytes(state.challenge) ||
      !timingSafeEqual(Buffer.from(pkce(verifier)), Buffer.from(state.challenge)) ||
      !state.session
    )
      throw refused();
    const nonce = digest(secretBytes(state.flow)!);
    const tokens = await this.deps.provider.exchange(
      { client, code, nonce, verifier, session: state.session },
      signal,
    );
    const access = await this.deps.provider.observe(tokens.accessToken, client.clientId, signal);
    const authenticatedAt = tokens.authenticatedAt;
    this.#fresh(turn);
    if (
      tokens.identity.issuer !== scope.issuer ||
      tokens.identity.subject !== state.session.subject ||
      access.issuer !== scope.issuer ||
      access.subject !== tokens.identity.subject ||
      access.clientId !== client.clientId ||
      access.active !== true ||
      access.kind !== "human" ||
      !access.audience.includes(scope.audience) ||
      !timestamp(access.expiresAt) ||
      access.expiresAt <= this.now() ||
      !timestamp(authenticatedAt) ||
      authenticatedAt > this.now() ||
      authenticatedAt !== Math.floor(state.session.verifiedAt / 1000) * 1000 ||
      (policy.organizationId !== undefined && access.organizationId !== policy.organizationId)
    )
      throw refused();
    let enterpriseEvidence: EnterpriseEvidence | undefined;
    if (policy.sso) {
      const { protocol, policyVersion, providerId, organizationId, maxAgeMs } = policy.sso;
      if (!text(state.upstreamSubject, 4096) || !scope.workspaceId) throw refused();
      const target = {
        productId: scope.productId,
        environment: scope.environment,
        issuer: scope.issuer,
        subject: access.subject,
        clientId: client.clientId,
        tenantId: scope.workspaceId,
        protocol,
        policyVersion,
        providerId,
        organizationId,
      };
      enterpriseEvidence = {
        ...target,
        upstreamSubject: state.upstreamSubject,
        providerSessionId: state.session.sessionId,
        authTime: authenticatedAt,
        verifiedAt: state.session.verifiedAt,
      };
      validateEnterpriseEvidence(enterpriseEvidence, target, this.now(), maxAgeMs);
    }
    if (state.method === "register" && !emailDomain(access.verifiedEmail)) throw refused();
    const admission = await this.#admission(turn, access);
    const { stamp } = await this.#policy(scope, signal);
    if (stamp !== state.policyStamp) throw refused();
    this.#fresh(turn);
    await this.deps.store.settle(turn.key, undefined, signal);
    this.#fresh(turn);
    const { issuer, subject, kind, clientId, audience, active, expiresAt } = access;
    const session = await this.deps.complete(
      {
        scope,
        policyStamp: state.policyStamp,
        flowExpiresAt: turn.expiresAt,
        providerSession: state.session,
        flow: state.flow,
        evidence: {
          issuer,
          subject,
          kind,
          clientId,
          audience,
          active,
          expiresAt,
          source: "authorization_code",
          flowDigest: nonce,
          proofId: digest(code),
        },
        authenticatedAt,
        accessToken: tokens.accessToken,
        ...(tokens.refreshToken === undefined ? {} : { refreshToken: tokens.refreshToken }),
        ...(enterpriseEvidence === undefined ? {} : { enterpriseEvidence }),
        ...(admission === undefined ? {} : { admission }),
      },
      signal,
    );
    this.#fresh(turn);
    if (expiresAt <= this.now()) throw refused();
    return { kind: "completed", session };
  }
}
