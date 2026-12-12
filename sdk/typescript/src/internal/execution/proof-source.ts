import type { AuditedAuthentication } from "../audited-authentication.js";
import type { AgentRuntime } from "../agents/runtime.js";
import type { BoundIdentity } from "../identity-runtime/types.js";
import type { ClientRegistry } from "./client-policy.js";
import type { ExecutionCredential, TaskOptions } from "./types.js";
import { bindProof, type Assignment, type Scope } from "./proof.js";
import { hashSecret } from "../binding.js";
import { bounded } from "../cancellation.js";
import { HeimdallError } from "../errors.js";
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
  if (c.kind === "human" && c.session && !("handle" in c))
    return { kind: c.kind, session: { ...c.session }, workloadEvidence: c.workloadEvidence };
  return denied();
}
async function humanAssignment(
  ports: ProofSources,
  principal: Principal,
  evidence: unknown,
  signal: AbortSignal,
): Promise<Assignment> {
  const verify = ports.options.verifyHumanWorkload;
  if (!verify) denied();
  const a = { ...(await bounded((s) => verify(evidence, s), signal)) };
  if (
    a.actor?.kind !== "human" ||
    a.actor.subject !== principal.subject ||
    a.actor.issuer !== principal.issuer ||
    a.clientId !== principal.clientId ||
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
    senderDigest: hashSecret(a.senderBinding),
    expiresAt: a.expiresAt,
    ...(a.authorityReference === undefined ? {} : { authorityReference: a.authorityReference }),
  });
}
export async function verifySource(
  ports: ProofSources,
  c: ExecutionCredential,
  signal: AbortSignal,
) {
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
  const human = await identity.authenticate(c.session, { signal, activity: false });
  const a = await humanAssignment(ports, human, c.workloadEvidence, signal);
  const evidence = proof(a);
  await auth.currentHuman(human, a.workspaceId, signal);
  return {
    assignment: a,
    evidence,
    async current(s: AbortSignal, authorized = false) {
      const now = await humanAssignment(ports, human, c.workloadEvidence, s);
      if (proof(now).proofDigest !== evidence.proofDigest || now.expiresAt !== a.expiresAt)
        denied();
      await auth.currentHuman(human, a.workspaceId, s, authorized);
    },
  };
}
export type Proof = Awaited<ReturnType<typeof verifySource>>;
