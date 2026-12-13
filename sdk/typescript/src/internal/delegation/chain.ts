import { checkCancellation } from "../errors.js";
import type {
  ActorRef,
  AuthorityCheck,
  EngineOptions,
  ExecutionEvidence,
  GrantRecord,
  LiveAuthority,
  Participant,
  RecordReference,
  Scope,
  Snapshot,
  Target,
} from "./types.js";
import {
  actorFields,
  forbidden,
  includesTarget,
  positive,
  sameActor,
  unavailable,
} from "./validation.js";

export async function participant(
  scope: Scope,
  live: LiveAuthority,
  actor: ActorRef,
  signal: AbortSignal,
): Promise<Participant> {
  checkCancellation(signal);
  const generation = await live.eligibility(scope, actor, signal);
  checkCancellation(signal);
  if (generation === 0) forbidden();
  if (!positive(generation)) unavailable();
  return { actor, generation };
}

export async function recheckParticipant(
  scope: Scope,
  live: LiveAuthority,
  previous: Participant,
  signal: AbortSignal,
): Promise<void> {
  const current = await participant(scope, live, previous.actor, signal);
  if (current.generation !== previous.generation) forbidden();
}

export async function requireAuthority(
  live: LiveAuthority,
  scope: Scope,
  check: AuthorityCheck,
  signal: AbortSignal,
): Promise<void> {
  checkCancellation(signal);
  const allowed = await live.check(scope, check, signal);
  checkCancellation(signal);
  if (allowed === false) forbidden();
  if (allowed !== true) unavailable();
}

export async function activeChain(
  snapshot: Snapshot,
  scope: Scope,
  live: LiveAuthority,
  leafId: string,
  audience: string,
  maxDepth: number,
  now: number,
  signal: AbortSignal,
  issuingAgent: EngineOptions["issuingAgent"],
): Promise<GrantRecord[]> {
  const chain: GrantRecord[] = [];
  const participants = new Set<string>();
  const visited = new Set<string>();
  let id: string | undefined = leafId;
  while (id !== undefined) {
    if (chain.length >= maxDepth || visited.has(id)) forbidden();
    visited.add(id);
    const grant: GrantRecord | undefined = await snapshot.get("grant", id);
    if (
      grant === undefined ||
      grant.audience !== audience ||
      grant.revoked ||
      now < grant.issuedAt ||
      grant.expiresAt <= now
    )
      forbidden();
    const child = chain.at(-1);
    if (child === undefined) {
      await recheckParticipant(scope, live, grant.recipient, signal);
      participants.add(JSON.stringify(actorFields(grant.recipient.actor)));
    } else if (
      child.parent === undefined ||
      grant.revision < child.parent.revision ||
      !grant.allowRedelegation ||
      !sameActor(child.grantor.actor, grant.recipient.actor) ||
      child.grantor.generation !== grant.recipient.generation
    ) {
      forbidden();
    }
    const grantor = JSON.stringify(actorFields(grant.grantor.actor));
    if (participants.has(grantor)) forbidden();
    participants.add(grantor);
    await recheckParticipant(scope, live, grant.grantor, signal);
    await requireIssuingExecution(
      snapshot,
      { ...grant, issuer: grant.grantor },
      signal,
      issuingAgent,
    );
    chain.push(grant);
    id = grant.parent?.id;
  }
  return chain;
}

export function lineageDeadline(chain: readonly GrantRecord[]): number {
  return Math.min(...chain.map((grant) => grant.expiresAt));
}

export async function requireDelegatedTarget(
  live: LiveAuthority,
  scope: Scope,
  chain: readonly GrantRecord[],
  execution: { readonly executor: ActorRef; readonly clientId: string } | undefined,
  target: Target,
  signal: AbortSignal,
): Promise<void> {
  const root = chain.at(-1)!;
  for (const grant of chain) {
    if (!includesTarget(grant.targets, target)) forbidden();
    await requireAuthority(
      live,
      scope,
      {
        purpose: "delegate",
        actor: grant.grantor.actor,
        subject: grant.grantor.actor,
        authority: root.grantor.actor,
        recipient: grant.recipient.actor,
        clientId: grant.clientId,
        audience: grant.audience,
        target,
      },
      signal,
    );
  }
  const exercise = {
    purpose: "exercise" as const,
    subject: root.grantor.actor,
    authority: root.grantor.actor,
    audience: root.audience,
    target,
  };
  const rootCheck = { ...exercise, actor: root.grantor.actor, clientId: root.clientId };
  if (root.issuerExecution !== undefined)
    await requireAuthority(live, scope, { ...rootCheck, purpose: "independent" }, signal);
  await requireAuthority(live, scope, rootCheck, signal);
  if (execution !== undefined)
    await requireAuthority(
      live,
      scope,
      { ...exercise, actor: execution.executor, clientId: execution.clientId },
      signal,
    );
}

interface IssuedAuthority {
  readonly issuer: Participant;
  readonly issuerExecution?: RecordReference;
  readonly parent?: RecordReference;
  readonly clientId: string;
  readonly audience: string;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly targets: readonly Target[];
}

export async function requireIssuingExecution(
  snapshot: Snapshot,
  grant: IssuedAuthority,
  signal: AbortSignal,
  issuingAgent: EngineOptions["issuingAgent"],
): Promise<void> {
  const { issuerExecution, issuer, parent } = grant;
  if (issuerExecution === undefined) {
    if (issuer.actor.kind === "agent" || parent !== undefined) forbidden();
    return;
  }
  const source = await snapshot.get("execution", issuerExecution.id);
  if (
    source === undefined ||
    source.revision !== issuerExecution.revision ||
    !sameActor(source.executor.actor, issuer.actor) ||
    source.executor.generation !== issuer.generation ||
    source.evidence.clientId !== grant.clientId ||
    source.evidence.audience !== grant.audience ||
    source.issuedAt > grant.issuedAt ||
    source.expiresAt < grant.expiresAt ||
    grant.targets.some((target) => !includesTarget(source.targets, target))
  )
    forbidden();
  if (parent === undefined) {
    if (source.evidence.mode !== "independent" || !sameActor(source.authority, issuer.actor))
      forbidden();
  } else if (
    source.evidence.mode !== "delegated" ||
    source.evidence.authorityId !== parent.id ||
    source.reference?.id !== parent.id ||
    source.reference.revision > parent.revision
  ) {
    forbidden();
  }
  await requireLiveIssuingAgent(source.evidence, signal, issuingAgent);
}

export async function requireLiveIssuingAgent(
  source: ExecutionEvidence,
  signal: AbortSignal,
  issuingAgent: EngineOptions["issuingAgent"],
): Promise<void> {
  if (source.executor.kind !== "agent") return;
  checkCancellation(signal);
  if (issuingAgent === undefined) unavailable();
  const active = await issuingAgent(source, signal);
  checkCancellation(signal);
  if (active === false) forbidden();
  if (active !== true) unavailable();
}
