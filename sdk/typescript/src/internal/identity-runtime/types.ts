import type { Principal, AuditAppend, Tenant } from "../../runtime.js";
import type { AuditedAuthentication, TenantSSOPolicySource } from "../audited-authentication.js";
import type { BoundSessionStore } from "../postgres/bound-storage.js";
import type {
  AdvanceInput,
  AdvanceResult,
  BeginInput,
  ClientRegistration,
  Dependencies,
  Progress,
  Admission,
  PolicyScope,
} from "../sign-in/types.js";
import type { createZitadelSignInProvider } from "../sign-in/zitadel.js";
import type {
  ClientLimits,
  Deployment,
  ManagementRequest,
  Page,
  PageQuery,
  ProviderCleanupStatus,
  WorkspacePolicy,
} from "../sessions-v06/types.js";

type Call = { signal: AbortSignal };
type ProviderSettings = Parameters<typeof createZitadelSignInProvider>[0];
export type SignInClient = ClientRegistration & { limits?: ClientLimits };
export type SessionCredential = Readonly<{ clientId: string; handle: string }>;
export type IssuedSession = SessionCredential & Readonly<{ sessionId: string; expiresAt: number }>;
export type SignIn = Readonly<{
  begin(input: BeginInput, request: Call): Promise<Progress>;
  advance(input: AdvanceInput, request: Call): Promise<AdvanceResult<IssuedSession>>;
}>;
export type SessionStatus = Readonly<{
  operationId: string;
  status: "confirmed";
  revision: number;
  replayed: boolean;
  providerCleanup: ProviderCleanupStatus;
}>;
export type { ProviderCleanupStatus } from "../sessions-v06/types.js";
type Change = (
  actor: Principal,
  target: string,
  request: Call & { idempotencyKey: string },
) => Promise<SessionStatus>;
export type SessionControls = Readonly<{
  list(actor: Principal, subject: string, query: PageQuery & Call): Promise<Page>;
  revoke: Change;
  revokeAll: Change;
  revokeByClient: Change;
  retryProviderCleanup(
    actor: Principal,
    clientId: string,
    request: Call,
  ): Promise<ProviderCleanupStatus>;
  refresh(credential: SessionCredential, request: Call): Promise<IssuedSession>;
}>;
export type SessionIdentity = Readonly<{ issuer: string; subject: string }>;
export type EnrollmentClaim = Readonly<{
  scope: PolicyScope;
  recipient: SessionIdentity;
  admission: Exclude<Admission, { kind: "public" }>;
}>;
export type IdentityOptions = Pick<
  ProviderSettings,
  "zitadelAPIAudience" | "federationCallbackUri" | "registration" | "recovery"
> &
  Pick<Dependencies<IssuedSession>, "policy" | "readDirectory" | "verifyInvitation"> & {
    clients: readonly SignInClient[];
    loginCredential(signal: AbortSignal): Promise<string>;
    flowLifetimeMs?: number;
    workspace?: WorkspacePolicy;
    /** Claim the approved source exactly once and return its current grant sponsor. */
    claimEnrollment?(input: EnrollmentClaim, signal: AbortSignal): Promise<SessionIdentity | null>;
    /** Authorize cross-account operations at product scope. Self service is checked separately. */
    authorizeManagement?(
      scope: Deployment,
      actor: SessionIdentity,
      request: ManagementRequest,
      signal: AbortSignal,
    ): Promise<boolean>;
  };
export type BoundIdentity = Readonly<{
  signIn: SignIn;
  authenticate(
    credential: SessionCredential,
    options: Call & { activity?: boolean },
  ): Promise<Principal>;
  sessions: SessionControls;
}>;
export type Ports = Readonly<{
  agentClients?: readonly string[];
  scope: Deployment;
  profile: "production" | "loopback";
  clientId: string;
  manifestVersion: number;
  modelId: string;
  ownerRole: string;
  roles: ReadonlySet<string>;
  tokenEndpoint: string;
  revocationEndpoint: string;
  clientSecret(signal: AbortSignal): Promise<string>;
  tenantSSO: TenantSSOPolicySource | undefined;
  storage: BoundSessionStore;
  auth: AuditedAuthentication;
  append: AuditAppend;
  tenant: (workspaceId: string) => Tenant;
}>;
