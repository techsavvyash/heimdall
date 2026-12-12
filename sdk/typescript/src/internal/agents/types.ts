import type { Pool } from "pg";

export type AgentScope = Readonly<{ productId: string; environment: string; issuer: string }>;

export type WorkloadRegistration = Readonly<{
  clientId: string;
  audience: string;
  workloadId: string;
  spiffeId?: string;
}>;

export type ExecutionMode = "independent" | "delegated" | "instructed";

export type WorkloadInvocation = WorkloadRegistration &
  Readonly<{
    workspaceId: string;
    executionId: string;
    credentialId: string;
    mode: ExecutionMode;
    authorityReference?: string;
    senderBinding: string;
    expiresAt: number;
  }>;

// This is a trusted host port. The host returns exactly one assignment after
// authenticating the calling application and enforcing exclusive execution use.
// Route parameters and unsigned headers cannot establish any of these facts.
export type HostWorkloadVerifier = {
  verifyRegistration(evidence: unknown, signal: AbortSignal): Promise<WorkloadRegistration>;
  verify(evidence: unknown, signal: AbortSignal): Promise<WorkloadInvocation>;
};

export type SpiffeBinding = {
  trustDomain: string;
  verify(
    evidence: unknown,
    signal: AbortSignal,
  ): Promise<Readonly<{ spiffeId: string; senderBinding: string }>>;
};

export type VerifiedAgent = WorkloadRegistration &
  Readonly<{
    actor: Readonly<{ kind: "agent"; issuer: string; subject: string }>;
    workspaceId: string;
    executionId: string;
    credentialId: string;
    mode: ExecutionMode;
    authorityReference?: string;
    senderDigest: string;
    expiresAt: number;
  }>;

export type AgentOperation =
  | "register"
  | "addCredential"
  | "rotateCredential"
  | "revokeCredential"
  | "disable";
type AgentPermission = `auth.agents.${AgentOperation | "status" | "retryCleanup"}`;
export type OperationTarget = Readonly<{
  operationId: string;
  agentSubject?: string;
  credentialId?: string;
  providerSubject?: string;
  keyId?: string;
}>;
export type AuthorizeAgentManagement = (
  actor: string,
  permission: AgentPermission,
  target: OperationTarget,
  signal: AbortSignal,
  actorEvidence: unknown,
) => Promise<void>;

export type ManagementInput = Readonly<{
  actor: string;
  operationId: string;
  actorEvidence?: unknown;
}>;
export type AgentTarget = ManagementInput & Readonly<{ agentSubject: string }>;
export type CredentialTarget = AgentTarget & Readonly<{ credentialId: string }>;
export type CredentialRegistration = AgentTarget &
  Readonly<{ providerSubject: string; keyId: string; workloadEvidence: unknown }>;
export type AgentReceipt = Pick<OperationTarget, "operationId" | "credentialId"> &
  Readonly<{
    agentSubject: string;
    action: AgentOperation;
    revision: number;
    providerCleanup?: "confirmed" | "pending" | "unknown";
  }>;

export type ZitadelOptions = Readonly<{
  transportProfile?: "production" | "loopback";
  audience: string;
  organizationId: string;
  requireKeyExpiry?: boolean;
  managementCredential(signal: AbortSignal): Promise<string>;
  introspection: Readonly<{ clientId: string; clientSecret: string }>;
}>;

export type AgentRuntimeOptions = Readonly<{
  scope: AgentScope;
  pool: Pool;
  clients: readonly string[];
  workload: HostWorkloadVerifier;
  spiffe?: SpiffeBinding;
  authorize: AuthorizeAgentManagement;
  zitadel: ZitadelOptions;
}>;
