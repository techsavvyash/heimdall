import type { ExecutionPrincipal } from "../../runtime.js";
import type { SessionCredential } from "../identity-runtime/types.js";
import type {
  AuthorityCheck,
  Limits,
  OperationReceipt,
  Scope,
  Target,
} from "../delegation/types.js";
import type { ClientPolicy } from "./client-policy.js";
import type { Assignment, Person } from "./proof.js";

export type TaskAssignment = Omit<Assignment, "senderDigest">;
/** Trusted backend evidence of an isolated human execution. Never populate from unsigned selectors. */
export type HumanWorkload = Omit<TaskAssignment, "credentialId" | "spiffeId"> & {
  readonly senderBinding: string;
};
export type TaskLimits = Readonly<{ targets: readonly Target[]; expiresAt: number }>;
export type ExecutionCredential =
  | Readonly<{ kind: "agent"; handle: string; workloadEvidence: unknown }>
  | Readonly<{ kind: "human"; session: SessionCredential; workloadEvidence: unknown }>;
export type TaskOptions = Readonly<{
  clients: readonly ClientPolicy[];
  delegation?: Limits;
  resolveTask(assignment: TaskAssignment, signal: AbortSignal): Promise<TaskLimits>;
  verifyHumanWorkload?(evidence: unknown, signal: AbortSignal): Promise<HumanWorkload>;
  /** Use the participant's own current session to prove an enterprise sign-in requirement. */
  participantSession?(
    actor: Person,
    workspaceId: string,
    signal: AbortSignal,
  ): Promise<SessionCredential | null>;
  constrain?(scope: Scope, check: AuthorityCheck, signal: AbortSignal): Promise<boolean>;
}>;
export type Executions = Readonly<{
  bind(
    credential: ExecutionCredential,
    input: Readonly<{ operationId: string }>,
    request: { signal: AbortSignal },
  ): Promise<OperationReceipt>;
  authenticate(
    credential: ExecutionCredential,
    request: { signal: AbortSignal },
  ): Promise<ExecutionPrincipal>;
}>;
