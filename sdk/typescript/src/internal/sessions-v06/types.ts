import type {
  BindingScope,
  PostgresBindings,
  ProviderEvidence as BindingEvidence,
} from "../binding.js";
import type { EnterpriseEvidence } from "../enterprise-evidence.js";
import type { RecordCipher } from "../envelopes.js";
import { HeimdallError } from "../errors.js";
import type { IdentityVerifier } from "../identity-verifier.js";

export type Deployment = Omit<BindingScope, "clientId">;
export type ProviderEvidence = BindingEvidence;
export type Family = Awaited<ReturnType<PostgresBindings["verify"]>>;
export type Issued = Family & { handle: string };

export type Execution = { credentialId?: string; executionId?: string };
export type ClientLimits = Readonly<{ absoluteMs: number; idleMs: number }>;
export type LimitRange = Readonly<{ minMs: number; maxMs: number; defaultMs?: number | undefined }>;
export type WorkspaceRule = Readonly<{
  revision: number;
  authenticationAgeMs?: number | undefined;
  idleMs?: number | undefined;
}>;
export type WorkspacePolicy = Readonly<{
  authenticationAge?: LimitRange | undefined;
  idle?: LimitRange | undefined;
  resolve(
    scope: BindingScope & { workspaceId: string },
    signal: AbortSignal,
  ): Promise<WorkspaceRule | null>;
}>;

export type ProviderTokens = { accessToken: string; refreshToken?: string | undefined };
export type LiveAccess = Readonly<{
  issuer: string;
  subject: string;
  clientId: string;
  audience: readonly string[];
  active: boolean;
  expiresAt: number;
  principal?: Awaited<ReturnType<IdentityVerifier["verify"]>>;
}>;
export type Options = Readonly<{
  clients: Readonly<Record<string, ClientLimits>>;
  // Only authorizes selection for the existing client cutoff command.
  agentClients?: readonly string[];
  workspace?: WorkspacePolicy;
  cipher: RecordCipher;
  checkSession?(
    sessionId: string,
    subject: string,
    verifiedAt: number,
    enterprise: boolean,
    signal: AbortSignal,
  ): Promise<void>;
  verifyAccess(scope: BindingScope, token: string, signal: AbortSignal): Promise<LiveAccess>;
  exchangeRefresh(
    scope: BindingScope,
    refreshToken: string,
    signal: AbortSignal,
    capture: (tokens: ProviderTokens) => Promise<void>,
  ): Promise<{ evidence: ProviderEvidence; tokens: ProviderTokens }>;
  revokeRefresh?(scope: BindingScope, refreshToken: string, signal: AbortSignal): Promise<void>;
  authorizeManagement?(
    scope: Deployment,
    actor: Actor,
    request: ManagementRequest,
    signal: AbortSignal,
  ): Promise<boolean>;
}>;
export type Issue = Execution & {
  flow: string;
  evidence: ProviderEvidence;
  tokens: ProviderTokens;
  providerSessionId?: string;
  providerVerifiedAt?: number;
  authenticatedAt?: number;
  workspaceId?: string;
  deviceLabel?: string;
  enterpriseEvidence?: EnterpriseEvidence | undefined;
};
export type Use = Execution & { handle: string; workspaceId?: string; activity?: boolean };
export type Used = {
  authenticatedAt?: number;
  family: Family;
  live: LiveAccess;
  enterpriseEvidence?: EnterpriseEvidence | undefined;
};

// Actor must come from the facade's current verified principal, never an HTTP field.
export type Actor = Readonly<{ principal: string }>;
export type ManagementRequest = Readonly<{
  action: "list" | "revoke" | "revokeAll" | "revokeByClient" | "retryProviderCleanup";
  target: string;
}>;
export type PageQuery = { limit?: number; cursor?: string };
export type SessionInfo = Readonly<{
  sessionId: string;
  clientId: string;
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
  revokedAt?: number;
  deviceLabel?: string;
}>;
export type Page = { sessions: readonly SessionInfo[]; nextCursor?: string | undefined };
export type Receipt = { revision: number; replayed: boolean };
export type ProviderCleanupStatus = "confirmed" | "pending" | "unknown";

export class ReauthenticationRequired extends HeimdallError {
  constructor() {
    super("unauthenticated");
    this.name = "ReauthenticationRequired";
  }
}
