export type { ResourceConditions } from "./internal/managed-resource-access.js";
export type { ResourcePolicyOptions } from "./internal/resource-policy.js";
export type {
  ResourceManagementOptions,
  ResourceInitializeInput,
  ResourceRetireInput,
  ResourceGrantInput,
  ResourceRevokeInput,
  ResourceRecoveryInput,
  ResourceMutationStatus,
} from "./resource-administration.js";
export type {
  GuardActor,
  GuardIdentity,
  GuardScope,
  GuardEffect,
  GuardResource,
  GuardCheck,
  GuardEvidence,
  GuardedOperation,
  GuardResolution,
  GuardRequest,
  Operation,
} from "./guard.js";
export type { RolePolicy, WorkspaceRolePolicyOptions } from "./internal/role-policy.js";
export type { PermissionDecision } from "./internal/permission-snapshot.js";
export type { AuthorityOptions } from "./internal/execution/authority.js";
export type {
  Executions,
  ExecutionCredential,
  TaskLimits,
  TaskAssignment,
  HumanWorkload,
} from "./internal/execution/types.js";
export type { ClientPolicy, ClientRule } from "./internal/execution/client-policy.js";
export type { AgentOptions, Agents } from "./internal/execution/administration.js";
export type { Handoffs } from "./internal/execution/handoff.js";
export type {
  HostWorkloadVerifier,
  WorkloadRegistration,
  WorkloadInvocation,
  SpiffeBinding,
  ExecutionMode,
} from "./internal/agents/types.js";
export type {
  ActorRef as TaskActor,
  Target as TaskTarget,
  OperationReceipt as ExecutionReceipt,
  Limits as DelegationLimits,
  AuthorityCheck,
  Scope as AuthorityScope,
} from "./internal/delegation/types.js";
export type {
  IdentityOptions,
  SignInClient,
  SessionCredential,
  IssuedSession,
  SessionControls,
  SignIn,
  BoundIdentity,
  SessionStatus,
  ProviderCleanupStatus,
  SessionIdentity,
  EnrollmentClaim,
} from "./internal/identity-runtime/types.js";
export { createPKCE, type PKCE } from "./internal/sign-in/pkce.js";
export type {
  BeginInput,
  AdvanceInput,
  Progress as SignInProgress,
  SignInPolicy,
  PolicyScope as SignInScope,
  Enrollment,
  Admission,
  Invitation,
  DirectoryObservation,
} from "./internal/sign-in/types.js";
export type {
  ClientLimits as SessionLimits,
  WorkspacePolicy as WorkspaceSessionPolicy,
  WorkspaceRule as WorkspaceSessionRule,
  ManagementRequest as SessionManagementRequest,
  SessionInfo,
  Page as SessionPage,
} from "./internal/sessions-v06/types.js";
export type {
  OAuthAuthorizationServer,
  OAuthContext,
  OAuthCredential,
  OAuthGrant,
  OAuthResourceClient,
  OAuthResourceOptions,
  OAuthSessionLink,
} from "./internal/oauth-resource.js";
export { createHeimdall } from "./runtime.js";
export type {
  Heimdall,
  Tenant,
  Resource,
  ResourceAccess,
  ResourceRef,
  ResourceDiscovery,
  ResourceDiscoveryOptions,
  ResourceSource,
  ResourceSummary,
  RuntimeOptions,
  ManagedExportPolicy,
  ManagedExportRequest,
  WorkspaceLifecyclePolicy,
  SessionOptions,
  Sessions,
  RuntimeStorage,
  IdentityGate,
  AuditAppend,
  AuditReceipt,
  Principal,
  OAuthPrincipal,
  OAuthResource,
  ExecutionPrincipal,
  DecisionActor,
} from "./runtime.js";
export { HeimdallError } from "./internal/errors.js";
export type {
  SessionStore,
  SessionStoreOptions,
  StoredSessionRecord,
} from "./internal/custom-session-store.js";
export { auditDigest as auditEventDigest } from "./internal/audit-receipts.js";

export type {
  DiscoveryOptions,
  Workspace,
  WorkspaceSource,
  WorkspaceDiscovery,
} from "./internal/workspace-discovery.js";

export type {
  WorkspaceOnboarding,
  WorkspaceOnboardingStatus,
  WorkspaceCreateInput,
  WorkspaceCreationPolicy,
} from "./internal/managed-onboarding.js";

export type {
  MembershipInput,
  MembershipImportInput,
  MembershipImportPolicy,
  WorkspaceRetirementInput,
  WorkspaceRetirementPolicy,
  WorkspaceRetirementStatus,
  MembershipStatus,
  Memberships,
} from "./internal/managed-memberships.js";

export type {
  Member,
  MemberPage,
  MemberQuery,
  MembershipDirectoryOptions,
} from "./internal/membership-directory.js";

export type { ReconcileOptions, ReconcileResult } from "./internal/reconcile-operations.js";

export type { TenantSSOPolicySource } from "./internal/audited-authentication.js";
export type { TenantSSOPolicy } from "./internal/enterprise-evidence.js";

export { revokeDirectoryGrant } from "./internal/directory-revocation.js";

export {
  actor,
  allOf,
  anyOf,
  attribute,
  authority,
  compilePolicy,
  deadline,
  equal,
  greaterThan,
  greaterThanOrEqual,
  inSet,
  initiator,
  lessThan,
  lessThanOrEqual,
  literal,
  not,
  now,
  parsePolicyJSON,
  parsePolicyYAML,
  relation,
  resource,
  role,
  unexpired,
  workspace,
  workspaceAttributes,
} from "./policy.js";
export type {
  AttributeDeclaration,
  AttributeObservation,
  AttributeResolver,
  CheckKind,
  CheckReference,
  CompiledPolicy,
  Expression,
  InputValue,
  Operand,
  PolicyCheck,
  PolicyDecision,
  PolicyDeclarations,
  PolicyDocument,
  PolicyEvaluation,
  PolicyLookup,
  PolicyScope,
  PolicySubject,
  Scalar,
  SubjectKind,
  ValueType,
} from "./policy.js";
