import type { BindingScope } from "../binding.js";
import type { EnterpriseEvidence, TenantSSOPolicy } from "../enterprise-evidence.js";
import type { FederatedSessionBinding } from "../token-verifier.js";

export type ClientRegistration = Readonly<{
  clientId: string;
  profile: "browser" | "native" | "cli";
  redirectUri: string;
  clientSecret?: string;
}>;
export type Intent = "sign-in" | "enroll" | "recover";
export type Method = "password" | "sso" | "register";
export type BeginInput = {
  clientId: string;
  browserBinding: string;
  intent: Intent;
  workspaceId?: string;
  method?: Method;
  codeChallenge?: string;
  invitationRef?: string;
};
type Factor =
  | { step: "password"; identifier: string; password: string }
  | { step: "registration"; email: string; givenName: string; familyName: string; password: string }
  | { step: "verify_email"; code: string; password: string }
  | { step: "recovery"; identifier: string }
  | { step: "reset_password"; code: string; password: string }
  | { step: "federation"; callbackUrl: string }
  | { step: "callback"; callbackUrl: string; verifier?: string }
  | { step: "cancel" };
export type AdvanceInput = Factor & { clientId: string; ref: string; browserBinding: string };
export type Step = Exclude<Factor["step"], "cancel">;
export type Progress =
  | {
      kind: "challenge";
      step: Exclude<Step, "federation" | "callback">;
      ref: string;
      expiresAt: number;
    }
  | {
      kind: "redirect";
      step: "federation" | "callback";
      ref: string;
      expiresAt: number;
      url: string;
    };
export type AdvanceResult<T> =
  | Progress
  | { kind: "completed"; session: T }
  | { kind: "cancelled" | "recovered" };

type Domain = Readonly<{ domain: string; verifiedUntil: number; role: string; ruleId: string }>;
export type Enrollment =
  | { kind: "public" }
  | { kind: "invitation-only"; roles: readonly string[] }
  | { kind: "verified-domain"; domains: readonly Domain[] }
  | { kind: "scim-only"; organizationId: string; ruleId: string; roles: readonly string[] };
export type SignInPolicy = Readonly<{
  revision: string;
  methods: readonly ("password" | "sso")[];
  allowRegistration?: boolean;
  allowRecovery?: boolean;
  organizationId?: string;
  sso?: TenantSSOPolicy;
  enrollment: Enrollment;
}>;
export type PolicyScope = BindingScope & { workspaceId?: string; intent: Intent };
type VerifiedIdentity = Readonly<{ issuer: string; subject: string }>;
export type Invitation = Readonly<{
  invitationId: string;
  workspaceId: string;
  recipient: VerifiedIdentity;
  expiresAt: number;
  roles: readonly string[];
}>;
export type DirectoryObservation = Readonly<{
  issuer: string;
  organizationId: string;
  subject: string;
  state: "active" | "inactive" | "initial" | "missing";
  externalId?: string;
  /** Opaque source revision for this approved activation. Required for enrollment. */
  activationId?: string;
}>;
type Grant = {
  workspaceId: string;
  roles: readonly string[];
  idempotencyKey: string;
  policyRevision: string;
};
export type Admission =
  | Readonly<{ kind: "public" }>
  | Readonly<Grant & { kind: "invitation-only"; invitationId: string; validUntil: number }>
  | Readonly<Grant & { kind: "verified-domain"; ruleId: string; validUntil: number }>
  | Readonly<
      Grant & {
        kind: "scim-only";
        ruleId: string;
        organizationId: string;
        activationId: string;
        externalIdDigest: string;
      }
    >;
export type EnrollmentAudit = Readonly<{
  scope: PolicyScope;
  identity: VerifiedIdentity;
  policyRevision: string;
  policy: Enrollment["kind"];
  outcome: "eligible" | "denied" | "unavailable";
}>;
type AccessEvidence = VerifiedIdentity & {
  kind: "human";
  clientId: string;
  audience: readonly string[];
  active: true;
  expiresAt: number;
};
export type ObservedAccess = Readonly<
  AccessEvidence & { organizationId: string; verifiedEmail?: string }
>;
export type Completion = Readonly<{
  policyStamp: string;
  flowExpiresAt: number;
  providerSession: ProviderSession;
  scope: PolicyScope;
  flow: string;
  evidence: AccessEvidence & { source: "authorization_code"; flowDigest: string; proofId: string };
  authenticatedAt: number;
  accessToken: string;
  refreshToken?: string;
  enterpriseEvidence?: EnterpriseEvidence;
  admission?: Admission;
}>;

export type FlowKey = Readonly<{ scope: BindingScope; refDigest: string; browserDigest: string }>;
export type StoredStep = Readonly<{ step: Step; expiresAt: number; sealed: string }>;
export type FlowStore = {
  start(key: FlowKey, step: StoredStep, signal: AbortSignal): Promise<void>;
  claim(key: FlowKey, step: Step, signal: AbortSignal): Promise<StoredStep>;
  settle(
    key: FlowKey,
    next: { key: FlowKey; step: StoredStep } | undefined,
    signal: AbortSignal,
  ): Promise<void>;
  cancel(key: FlowKey, signal: AbortSignal): Promise<void>;
};

export type ProviderSession = Readonly<{ subject: string; sessionId: string; verifiedAt: number }>;
type PreparedFederation = Readonly<{
  authRequestId: string;
  intentId: string;
  authorizationUrl: string;
}>;
type Authorization = Readonly<{
  state: string;
  nonce: string;
  challenge: string;
  organizationId?: string;
}>;
export type Provider = {
  supportsRegistration: boolean;
  supportsRecovery: boolean;
  supportsFederation: boolean;
  authorizationUrl(client: ClientRegistration, input: Authorization): string;
  password(
    input: {
      authorizationUrl: string;
      client: ClientRegistration;
      state: string;
      identifier?: string;
      subject?: string;
      password: string;
      organizationId?: string;
    },
    signal: AbortSignal,
  ): Promise<{ url: string; session: ProviderSession }>;
  startFederation(
    input: { authorizationUrl: string; state: string; policy: TenantSSOPolicy },
    signal: AbortSignal,
  ): Promise<PreparedFederation>;
  finishFederation(
    input: PreparedFederation & {
      state: string;
      callbackUrl: string;
      policy: TenantSSOPolicy;
      client: ClientRegistration;
    },
    signal: AbortSignal,
  ): Promise<{ url: string; session: ProviderSession; upstreamSubject: string }>;
  exchange(
    input: {
      client: ClientRegistration;
      code: string;
      nonce: string;
      verifier: string;
      session: FederatedSessionBinding;
    },
    signal: AbortSignal,
  ): Promise<{
    identity: VerifiedIdentity;
    authenticatedAt: number;
    accessToken: string;
    refreshToken?: string;
  }>;
  observe(accessToken: string, clientId: string, signal: AbortSignal): Promise<ObservedAccess>;
  register(
    input: { email: string; givenName: string; familyName: string; password: string },
    signal: AbortSignal,
  ): Promise<string | undefined>;
  verifyEmail(subject: string, code: string, signal: AbortSignal): Promise<void>;
  startRecovery(identifier: string, signal: AbortSignal): Promise<string | undefined>;
  finishRecovery(
    subject: string,
    code: string,
    password: string,
    signal: AbortSignal,
  ): Promise<void>;
};

export type Dependencies<T> = {
  store: FlowStore;
  provider: Provider;
  policy(scope: PolicyScope, signal: AbortSignal): Promise<SignInPolicy>;
  beginBinding(scope: BindingScope, signal: AbortSignal): Promise<{ flow: string }>;
  complete(input: Completion, signal: AbortSignal): Promise<T>;
  auditEnrollment(event: EnrollmentAudit, signal: AbortSignal): Promise<void>;
  verifyInvitation?(
    scope: PolicyScope,
    ref: string,
    recipient: VerifiedIdentity,
    signal: AbortSignal,
  ): Promise<Invitation | undefined>;
  readDirectory?(
    scope: PolicyScope,
    organizationId: string,
    subject: string,
    signal: AbortSignal,
  ): Promise<DirectoryObservation>;
};
