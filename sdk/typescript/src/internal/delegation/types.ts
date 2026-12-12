export interface Scope {
  readonly productId: string;
  readonly environment: string;
  readonly workspaceId: string;
}

export interface ActorRef {
  readonly kind: "human" | "agent";
  readonly issuer: string;
  readonly subject: string;
}

// A workspace permission is distinct from a permission on one resource.
export interface Target {
  readonly permission: string;
  readonly resourceType?: string;
  // Supply the immutable SDK resource incarnation ID.
  readonly resourceId?: string;
}

export type Mode = "independent" | "delegated" | "instructed";

export interface ExecutionEvidence {
  readonly executor: ActorRef;
  readonly clientId: string;
  readonly audience: string;
  readonly executionId: string;
  readonly mode: Mode;
  readonly authorityId?: string;
  readonly proofDigest: string;
}

export interface Caller {
  readonly actor: ActorRef;
  readonly clientId: string;
  readonly audience: string;
  readonly execution?: ExecutionEvidence;
}

export interface Limits {
  readonly maxDepth: number;
  readonly maxLifetimeMs: number;
}

export interface EngineOptions {
  readonly delegation?: Limits;
  readonly now?: () => number;
  readonly issuingAgent?: (source: ExecutionEvidence, signal: AbortSignal) => Promise<boolean>;
}

export interface AuthorityCheck {
  readonly purpose: "exercise" | "delegate" | "request" | "independent";
  readonly actor: ActorRef;
  readonly subject: ActorRef;
  readonly authority: ActorRef;
  readonly recipient?: ActorRef;
  /** The verified initiator of an instructed exercise. */
  readonly initiator?: ActorRef;
  readonly clientId: string;
  readonly audience: string;
  readonly target: Target;
}

export interface LiveAuthority {
  // Both ports must apply the live workspace gate. Eligibility returns zero
  // for an ineligible identity, and propagates authoritative read failures.
  eligibility(scope: Scope, actor: ActorRef, signal: AbortSignal): Promise<number>;
  check(scope: Scope, check: AuthorityCheck, signal: AbortSignal): Promise<boolean>;
}

export interface CreateGrant {
  readonly operationId: string;
  readonly grantId: string;
  readonly caller: Caller;
  readonly recipient: ActorRef;
  readonly targets: readonly Target[];
  readonly expiresAt: number;
  readonly allowRedelegation: boolean;
}

export interface RevokeGrant {
  readonly operationId: string;
  readonly grantId: string;
  readonly caller: Caller;
  readonly expectedRevision: number;
}

export interface RestrictGrant extends RevokeGrant {
  readonly targets: readonly Target[];
  readonly expiresAt: number;
  readonly allowRedelegation: boolean;
}

export interface AuthorizeInstruction {
  readonly operationId: string;
  readonly instructionId: string;
  readonly caller: Caller;
  readonly executor: ActorRef;
  readonly target: Target;
  readonly expiresAt: number;
}

export interface BindExecution {
  readonly operationId: string;
  readonly evidence: ExecutionEvidence;
  readonly targets: readonly Target[];
  readonly expiresAt: number;
}

export interface RecordReference {
  readonly id: string;
  readonly revision: number;
}

export interface OperationReceipt extends RecordReference {
  readonly kind: StateRecord["kind"];
}

export interface ExecutionContext {
  readonly executionId: string;
  readonly mode: Mode;
  readonly actor: ActorRef;
  readonly authority: ActorRef;
  readonly initiator?: ActorRef;
  readonly clientId: string;
  readonly audience: string;
  readonly expiresAt: number;
  readonly grantLineage: readonly RecordReference[];
  readonly instructionId?: string;
}

interface StateHeader extends RecordReference {
  readonly formatVersion: 1;
  readonly issuedAt: number;
  readonly expiresAt: number;
}

export interface Participant {
  readonly actor: ActorRef;
  readonly generation: number;
}

export interface GrantRecord extends StateHeader {
  readonly kind: "grant";
  readonly grantor: Participant;
  readonly recipient: Participant;
  readonly clientId: string;
  readonly audience: string;
  readonly targets: readonly Target[];
  readonly allowRedelegation: boolean;
  readonly parent?: RecordReference;
  readonly issuerExecution?: RecordReference;
  readonly revoked: boolean;
}

export interface InstructionRecord extends StateHeader {
  readonly kind: "instruction";
  readonly initiator: Participant;
  readonly executor: Participant;
  readonly clientId: string;
  readonly audience: string;
  readonly target: Target;
  readonly issuerExecution?: RecordReference;
}

export interface ExecutionRecord extends StateHeader {
  readonly kind: "execution";
  readonly evidence: ExecutionEvidence;
  readonly executor: Participant;
  readonly authority: ActorRef;
  readonly initiator?: ActorRef;
  readonly reference?: RecordReference;
  readonly targets: readonly Target[];
}

export type StateRecord = GrantRecord | InstructionRecord | ExecutionRecord;

export interface Snapshot {
  get(kind: "grant", id: string): Promise<GrantRecord | undefined>;
  get(kind: "instruction", id: string): Promise<InstructionRecord | undefined>;
  get(kind: "execution", id: string): Promise<ExecutionRecord | undefined>;
}

export interface WriteSnapshot extends Snapshot {
  put(record: StateRecord, previousRevision: number, checkDeadline?: () => void): Promise<void>;
}

export interface Store {
  read<T>(
    scope: Scope,
    signal: AbortSignal,
    action: (snapshot: Snapshot) => Promise<T>,
  ): Promise<T>;
  write(
    scope: Scope,
    operationId: string,
    digest: string,
    signal: AbortSignal,
    action: (snapshot: WriteSnapshot) => Promise<OperationReceipt>,
  ): Promise<OperationReceipt>;
}
