import type { AuditedAuthentication } from "../audited-authentication.js";
import type { AgentRuntime } from "../agents/runtime.js";
import type { BoundIdentity } from "../identity-runtime/types.js";
import type { ClientRegistry } from "./client-policy.js";
import type { ExecutionCredential, TaskOptions } from "./types.js";
import { bindProof, reference, type Assignment, type Scope } from "./proof.js";
import { hashSecret } from "../binding.js";
import { bounded } from "../cancellation.js";
import { checkCancellation, HeimdallError } from "../errors.js";
import type { Principal } from "../../runtime.js";

export type ProofSources = Readonly<{
  scope: Scope;
  registry: ClientRegistry;
  auth: AuditedAuthentication;
  agents?: AgentRuntime;
  identity: BoundIdentity;
  options: TaskOptions;
}>;
function denied(): never {
  throw new HeimdallError("unauthenticated");
}
export function snapshotCredential(input: ExecutionCredential): ExecutionCredential {
  const c = { ...input };
  if (c.kind === "agent" && typeof c.handle === "string" && !("session" in c))
    return { kind: c.kind, handle: c.handle, workloadEvidence: c.workloadEvidence };
  if (c.kind === "human" && c.session && !("handle" in c)) {
    const { clientId, handle } = c.session;
    if (typeof clientId === "string" && typeof handle === "string")
      return {
        kind: c.kind,
        session: Object.freeze({ clientId, handle }),
        workloadEvidence: c.workloadEvidence,
      };
  }
  return denied();
}
async function humanAssignment(
  ports: ProofSources,
  principal: Principal,
  sessionDigest: string,
  evidence: unknown,
  signal: AbortSignal,
): Promise<Assignment> {
  const verify = ports.options.verifyHumanWorkload;
  if (!verify) denied();
  const operation = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
  let a: Awaited<ReturnType<typeof verify>>;
  try {
    const observed = await bounded((s) => verify(evidence, s), operation);
    checkCancellation(operation);
    a = { ...observed, actor: { ...observed?.actor } };
  } catch (error) {
    checkCancellation(operation);
    if (error instanceof HeimdallError) throw new HeimdallError(error.code);
    if (error instanceof DOMException && error.name === "AbortError")
      throw new HeimdallError("cancelled");
    if (error instanceof DOMException && error.name === "TimeoutError")
      throw new HeimdallError("deadline_exceeded");
    throw new HeimdallError("unavailable");
  }
  if (
    a.actor?.kind !== "human" ||
    a.actor.subject !== principal.subject ||
    a.actor.issuer !== principal.issuer ||
    a.clientId !== principal.clientId ||
    !Number.isSafeInteger(a.expiresAt) ||
    a.expiresAt <= 0 ||
    "credentialId" in a ||
    "spiffeId" in a
  )
    denied();
  return Object.freeze({
    actor: Object.freeze({
      kind: "human" as const,
      issuer: principal.issuer,
      subject: principal.subject,
    }),
    clientId: a.clientId,
    workspaceId: a.workspaceId,
    audience: a.audience,
    workloadId: a.workloadId,
    executionId: a.executionId,
    mode: a.mode,
    senderDigest: reference(
      "human-session-assignment",
      sessionDigest,
      hashSecret(a.senderBinding),
      String(a.expiresAt),
    ),
    expiresAt: a.expiresAt,
    ...(a.authorityReference === undefined ? {} : { authorityReference: a.authorityReference }),
  });
}
export async function verifySource(
  ports: ProofSources,
  credential: ExecutionCredential,
  signal: AbortSignal,
) {
  checkCancellation(signal);
  const c = snapshotCredential(credential);
  const { scope, registry, agents, identity, auth } = ports;
  const proof = (a: Assignment) => bindProof(scope, registry, a, Date.now());
  if (c.kind === "agent") {
    if (!agents) denied();
    const a = await agents.verify(c, signal);
    const evidence = proof(a);
    return {
      assignment: a,
      evidence,
      async current(s: AbortSignal) {
        const now = await agents.recheck(a, c.workloadEvidence, s);
        if (proof(now).proofDigest !== evidence.proofDigest) denied();
      },
    };
  }
  const { session, workloadEvidence } = c;
  // A provider refresh may replace tokens, but it preserves the session handle.
  const sessionDigest = hashSecret(session.handle);
  const verifySession = async (s: AbortSignal) => {
    const human = await identity.authenticate(session, { signal: s, activity: false });
    checkCancellation(s);
    if (human?.kind !== "human" || human.clientId !== session.clientId) denied();
    return human;
  };
  const human = await verifySession(signal);
  const a = await humanAssignment(ports, human, sessionDigest, workloadEvidence, signal);
  const evidence = proof(a);
  await auth.currentHuman(human, a.workspaceId, signal);
  checkCancellation(signal);
  return {
    assignment: a,
    evidence,
    async current(s: AbortSignal, authorized = false) {
      const fresh = await verifySession(s);
      if (fresh.issuer !== human.issuer || fresh.subject !== human.subject) denied();
      const now = await humanAssignment(ports, fresh, sessionDigest, workloadEvidence, s);
      if (proof(now).proofDigest !== evidence.proofDigest) denied();
      await auth.currentHuman(fresh, a.workspaceId, s, authorized);
      checkCancellation(s);
    },
  };
}
export type Proof = Awaited<ReturnType<typeof verifySource>>;
