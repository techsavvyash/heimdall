import { validClientId } from "./endpoints.js";
type Subject = { kind: "human" | "agent"; subject: string };
export type ExecutionAudit = Readonly<{
  mode: "independent" | "delegated" | "instructed";
  workspaceId: string;
  clientId: string;
  executionDigest: string;
  workloadDigest: string;
  credentialDigest?: string;
  authority: Subject;
  initiator?: Subject;
  lineage: readonly string[];
  instructionDigest?: string;
}>;

const digest = (v: unknown): v is string =>
  typeof v === "string" && /^[a-f0-9]{64}(?![\s\S])/.test(v);
function subject(value: unknown): value is Subject {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const ref = value as Subject;
  return (
    Object.keys(ref).length === 2 &&
    Object.hasOwn(value, "kind") &&
    Object.hasOwn(value, "subject") &&
    (ref.kind === "human" || ref.kind === "agent") &&
    typeof ref.subject === "string" &&
    ref.subject.isWellFormed() &&
    Array.from(ref.subject).length <= 1024 &&
    !!ref.subject
  );
}
const required = [
  "mode",
  "workspaceId",
  "clientId",
  "executionDigest",
  "workloadDigest",
  "authority",
  "lineage",
];
const optional = ["credentialDigest", "instructionDigest", "initiator"];
export function executionShape(value: unknown): value is ExecutionAudit {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const e = value as ExecutionAudit;
  return (
    required.every((k) => Object.hasOwn(e, k)) &&
    Object.keys(e).every((k) => required.includes(k) || optional.includes(k)) &&
    ["independent", "delegated", "instructed"].includes(e.mode) &&
    typeof e.workspaceId === "string" &&
    /^[A-Za-z0-9_-]{1,128}(?![\s\S])/.test(e.workspaceId) &&
    validClientId(e.clientId) &&
    digest(e.executionDigest) &&
    digest(e.workloadDigest) &&
    subject(e.authority) &&
    (!Object.hasOwn(e, "credentialDigest") || digest(e.credentialDigest)) &&
    (!Object.hasOwn(e, "initiator") || subject(e.initiator)) &&
    (!Object.hasOwn(e, "instructionDigest") || digest(e.instructionDigest)) &&
    Array.isArray(e.lineage) &&
    e.lineage.length <= 32 &&
    new Set(e.lineage).size === e.lineage.length &&
    Array.from(e.lineage).every(digest)
  );
}
function matchesKind(ref: Subject) {
  return ref.subject.startsWith("heimdall_agent_") === (ref.kind === "agent");
}
// Only verified SDK events can carry the task context. Scope mismatches
// must remain auditable even when the requested workspace is different.
export function validExecutionActor(
  event: {
    actor: { kind: string; subject?: string; clientId?: string; execution?: ExecutionAudit };
    action?: string;
    source: string;
    eventType: string;
    tenantId: string | null;
    outcome: string;
  },
  origin: string,
) {
  const { actor } = event;
  if (
    Object.hasOwn(actor, "clientId") &&
    (origin !== "sdk" ||
      event.source !== "sdk" ||
      actor.kind !== "user" ||
      Object.hasOwn(actor, "execution") ||
      !validClientId(actor.clientId))
  )
    return false;
  if (!Object.hasOwn(actor, "execution")) return actor.kind !== "agent";
  const e = actor.execution;
  if (
    origin !== "sdk" ||
    event.source !== "sdk" ||
    !executionShape(e) ||
    !["user", "agent"].includes(actor.kind) ||
    !actor.subject ||
    ![
      "heimdall.authorization.requested",
      "heimdall.authorization.completed",
      "heimdall.authentication.completed",
      "heimdall.policy.completed",
    ].includes(event.eventType) ||
    !event.tenantId ||
    (["allow", "succeeded"].includes(event.outcome) && event.tenantId !== e.workspaceId)
  )
    return false;
  const kind = actor.kind === "agent" ? "agent" : "human";
  if (
    !matchesKind({ kind, subject: actor.subject }) ||
    !matchesKind(e.authority) ||
    (e.initiator && !matchesKind(e.initiator)) ||
    (kind === "agent") !== (e.credentialDigest !== undefined)
  )
    return false;
  const own = e.authority.kind === kind && e.authority.subject === actor.subject;
  if (e.mode === "delegated")
    return !own && e.lineage.length > 0 && !e.initiator && !e.instructionDigest;
  if (!own || e.lineage.length) return false;
  return e.mode === "instructed"
    ? !!e.initiator && !!e.instructionDigest && e.initiator.subject !== actor.subject
    : !e.initiator && !e.instructionDigest;
}
