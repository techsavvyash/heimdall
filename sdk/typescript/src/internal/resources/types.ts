export type ResourceScope = Readonly<{
  productId: string;
  environment: string;
  storeId: string;
  modelId: string;
  modelHash: string;
  manifestVersion: number;
  policyRevision?: string;
}>;

export type ResourceRef = Readonly<{ workspaceId: string; type: string; id: string }>;
export type Incarnation = ResourceRef & Readonly<{ incarnation: string }>;
export type Tuple = Readonly<{ user: string; relation: string; object: string }>;
export type Graph = {
  has(tuple: Tuple, signal: AbortSignal): Promise<boolean>;
  check(tuple: Tuple, signal: AbortSignal): Promise<boolean>;
  write(writes: readonly Tuple[], deletes: readonly Tuple[], signal: AbortSignal): Promise<void>;
};
export type Definition = Readonly<{
  graphType: string;
  creatorRelation?: string;
  relations: Readonly<
    Record<
      string,
      {
        assignment: string;
        kind: "user" | "workspace_members";
        manage: string;
      }
    >
  >;
}>;

type Kind = "initialize" | "grant" | "revoke" | "retire";
export type Mutation = Readonly<{
  kind: Kind;
  incarnation: string;
  actor: string;
  idempotencyKey: string;
  relation?: string;
  target?: string;
  expiresAt?: number;
}>;
export type Command = Readonly<{
  resource: Incarnation;
  kind: Kind;
  actor: string;
  actorGeneration: number;
  target: string | null;
  targetGeneration: number | null;
  relation: string | null;
  manage: string | null;
  creatorRelation: string | null;
  expiresAt: number | null;
  edgeSubject: string | null;
  /** Durable graph layout stored with the incarnation. */
  pin: string;
  /** Exact policy and model binding for operation replay and recovery. */
  operationPin: string;
}>;
export type Receipt = Readonly<{
  operationId: string;
  status: "confirmed";
}>;
export type MutationAudit = Readonly<{
  operationId: string;
  action: `resource.${Kind}`;
  stage: "intent" | "completion" | "recovery";
  status: "dispatching" | "confirmed";
  actor: string;
  resource: Incarnation;
}>;
export type RecoveryContext = Readonly<{
  scope: ResourceScope;
  operationId: string;
  gateRevision: string;
  operator: string;
  resource: Incarnation;
  kind: Kind;
}>;
export type Consult = {
  resource: Incarnation;
  nowMillis: number;
  creatorRelation?: string;
  relation(name: string, user: string, generation: number, historical?: boolean): Promise<boolean>;
};

type Gate = { lifecycle: string; blocked: boolean; revision: string };
type ResourceRecord = { pin: string; retired: boolean; creator: string | null };
export type Operation = {
  operationId: string;
  requestDigest: string;
  gateRevision: string;
  state: "dispatching" | "confirmed" | "completed";
  command: Command;
};

export type Store = {
  ready(signal: AbortSignal): Promise<void>;
  gate(scope: ResourceScope, workspace: string, signal: AbortSignal): Promise<Gate | null>;
  incarnation(
    scope: ResourceScope,
    ref: Incarnation,
    signal: AbortSignal,
  ): Promise<ResourceRecord | null>;
  businessId(
    scope: ResourceScope,
    workspace: string,
    type: string,
    incarnation: string,
    signal: AbortSignal,
  ): Promise<string | null>;
  assignment(
    scope: ResourceScope,
    ref: Incarnation,
    relation: string,
    subject: string,
    signal: AbortSignal,
  ): Promise<{ expiresAt: number | null } | null>;
  find(
    scope: ResourceScope,
    id: string,
    signal: AbortSignal,
    workspace?: string,
  ): Promise<Operation | null>;
  reserve(
    scope: ResourceScope,
    revision: string,
    id: string,
    digest: string,
    command: Command,
    signal: AbortSignal,
  ): Promise<{ claimed: boolean; operation: Operation }>;
  confirm(
    scope: ResourceScope,
    operation: Operation,
    proof: string | null,
    signal: AbortSignal,
  ): Promise<void>;
  complete(scope: ResourceScope, operation: Operation, signal: AbortSignal): Promise<void>;
};

export type Options = {
  store: Store;
  scope: ResourceScope;
  graph: Graph;
  lookup(ref: ResourceRef, signal: AbortSignal): Promise<string | null>;
  definition(type: string): Definition | undefined;
  generation(workspaceId: string, user: string, signal: AbortSignal): Promise<number>;
  member(workspaceId: string, user: string, signal: AbortSignal): Promise<boolean>;
  authorize(command: Command, signal: AbortSignal): Promise<boolean>;
  audit(event: MutationAudit, signal: AbortSignal): Promise<void>;
  verifyQuiescence(context: RecoveryContext, proof: string, signal: AbortSignal): Promise<boolean>;
  now?: () => number;
};
