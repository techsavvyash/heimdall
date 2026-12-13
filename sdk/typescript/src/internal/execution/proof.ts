import { createHash } from "node:crypto";
import { HeimdallError } from "../errors.js";
import { encodeIdentity } from "../identity-encoding.js";
import type { Kind, Mode, ClientRegistry } from "./client-policy.js";
export type Scope = Readonly<{
  productId: string;
  environment: string;
  issuer: string;
  audience: string;
}>;
export type Person = Readonly<{ issuer: string; subject: string; kind: Kind }>;
export type Assignment = Readonly<{
  actor: Person;
  clientId: string;
  workspaceId: string;
  audience: string;
  workloadId: string;
  senderDigest: string;
  executionId: string;
  mode: Mode;
  expiresAt: number;
  authorityReference?: string;
  credentialId?: string;
  spiffeId?: string;
}>;
// Length-prefixed UTF-8 keeps structured references unambiguous across runtimes.
// Only the trusted verifier can supply the binding. This hash is never a credential.
export function reference(domain: string, ...fields: string[]) {
  const h = createHash("sha256").update("heimdall.execution.v1\0");
  for (const part of [domain, ...fields]) {
    if (typeof part !== "string" || !part.isWellFormed() || Buffer.byteLength(part) > 16384)
      throw new HeimdallError("invalid_argument");
    const b = Buffer.alloc(4);
    b.writeUInt32BE(Buffer.byteLength(part));
    h.update(b).update(part);
  }
  return h.digest("hex");
}
const id = (s: unknown): s is string =>
  typeof s === "string" && /^[A-Za-z0-9_-]{1,128}(?![\s\S])/.test(s);
function matches(scope: Scope, actor: Person) {
  return (
    !!actor &&
    actor.issuer === scope.issuer &&
    typeof actor.subject === "string" &&
    !!actor.subject &&
    actor.subject.isWellFormed() &&
    Buffer.byteLength(actor.subject) <= 1024 &&
    (actor.kind === "human" || actor.kind === "agent") &&
    actor.subject.startsWith("heimdall_agent_") === (actor.kind === "agent")
  );
}
export function bindProof(
  scope: Scope,
  registry: ClientRegistry,
  assignment: Assignment,
  now: number,
) {
  const a = assignment;
  if (
    !a ||
    !matches(scope, a.actor) ||
    !id(a.executionId) ||
    !id(a.workspaceId) ||
    !id(a.workloadId) ||
    !Number.isSafeInteger(a.expiresAt) ||
    a.expiresAt <= now ||
    a.audience !== scope.audience ||
    typeof a.senderDigest !== "string" ||
    !/^[a-f0-9]{64}(?![\s\S])/.test(a.senderDigest) ||
    !["independent", "delegated", "instructed"].includes(a.mode) ||
    !registry.accepts(a.clientId, a.actor.kind, a.mode) ||
    (a.actor.kind === "agent"
      ? !id(a.credentialId)
      : a.credentialId !== undefined || a.spiffeId !== undefined) ||
    (a.spiffeId !== undefined &&
      (typeof a.spiffeId !== "string" ||
        !a.spiffeId.startsWith("spiffe://") ||
        a.spiffeId.length > 2048)) ||
    (a.mode === "independent" ? a.authorityReference !== undefined : !id(a.authorityReference))
  )
    throw new HeimdallError("unauthenticated");
  const proofDigest = reference(
    "assignment",
    scope.productId,
    scope.environment,
    a.workspaceId,
    a.actor.kind,
    encodeIdentity(a.actor.issuer, a.actor.subject),
    a.clientId,
    a.audience,
    a.workloadId,
    a.spiffeId ?? "",
    a.credentialId ?? "",
    a.senderDigest,
    a.executionId,
    a.mode,
    a.authorityReference ?? "",
  );
  return Object.freeze({
    executor: Object.freeze({
      issuer: a.actor.issuer,
      subject: a.actor.subject,
      kind: a.actor.kind,
    }),
    clientId: a.clientId,
    audience: a.audience,
    executionId: a.executionId,
    mode: a.mode,
    proofDigest,
    ...(a.authorityReference ? { authorityId: a.authorityReference } : {}),
  });
}
