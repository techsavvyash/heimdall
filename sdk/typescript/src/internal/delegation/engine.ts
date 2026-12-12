import { HeimdallError, checkCancellation } from "../errors.js";
import {
  activeChain,
  lineageDeadline,
  participant,
  recheckParticipant,
  requireAuthority,
  requireDelegatedTarget,
  requireIssuingExecution,
  requireLiveIssuingAgent,
} from "./chain.js";
import type {
  ActorRef,
  AuthorizeInstruction,
  BindExecution,
  Caller,
  CreateGrant,
  EngineOptions,
  ExecutionContext,
  ExecutionEvidence,
  ExecutionRecord,
  GrantRecord,
  InstructionRecord,
  Limits,
  LiveAuthority,
  OperationReceipt,
  Participant,
  RestrictGrant,
  RevokeGrant,
  Scope,
  Snapshot,
  StateRecord,
  Store,
  Target,
} from "./types.js";
import {
  actorFields,
  actorRef,
  callerFields,
  callerRef,
  evidenceFields,
  executionEvidence,
  forbidden,
  identicalProof,
  identifier,
  includesTarget,
  invalid,
  operationDigest,
  positive,
  sameActor,
  targetKey,
  targetRef,
  targetRefs,
  unavailable,
  validateLimits,
  validateScope,
} from "./validation.js";

type Resolved = {
  readonly executor: Participant;
  readonly authority: ActorRef;
  readonly chain: readonly GrantRecord[];
  readonly instruction?: InstructionRecord;
};

type Bound = { readonly record: ExecutionRecord; readonly resolved: Resolved };

function receipt(record: StateRecord): OperationReceipt {
  return { kind: record.kind, id: record.id, revision: record.revision };
}

export class Engine {
  readonly #limits: Limits | undefined;
  readonly #clock: () => number;
  readonly #issuingAgent: EngineOptions["issuingAgent"];

  constructor(
    readonly store: Store,
    readonly live: LiveAuthority,
    options: EngineOptions = {},
  ) {
    if (
      typeof store?.read !== "function" ||
      typeof store.write !== "function" ||
      typeof live?.eligibility !== "function" ||
      typeof live.check !== "function" ||
      (options.issuingAgent !== undefined && typeof options.issuingAgent !== "function")
    )
      invalid();
    if (options.delegation !== undefined) {
      validateLimits(options.delegation);
      this.#limits = { ...options.delegation };
    }
    this.#clock = options.now ?? Date.now;
    this.#issuingAgent = options.issuingAgent;
  }

  async createGrant(
    scope: Scope,
    command: CreateGrant,
    signal: AbortSignal,
  ): Promise<OperationReceipt> {
    const { operationId, grantId, expiresAt, allowRedelegation } = command;
    const limits = this.#delegation();
    const caller = callerRef(command.caller);
    const recipient = actorRef(command.recipient);
    const targets = targetRefs(command.targets);
    if (!identifier(grantId) || !positive(expiresAt) || typeof allowRedelegation !== "boolean")
      invalid();
    if (sameActor(caller.actor, recipient) || caller.execution?.mode === "instructed") forbidden();
    const digest = operationDigest(
      "create",
      grantId,
      ...callerFields(caller),
      ...actorFields(recipient),
      String(expiresAt),
      String(allowRedelegation),
      ...targets.map(targetKey),
    );
    return this.#write(scope, operationId, digest, signal, async (snapshot) => {
      const issuedAt = this.#now();
      this.#deadline(issuedAt, expiresAt, limits.maxLifetimeMs);
      const bound = await this.#issuingCaller(
        snapshot,
        scope,
        caller,
        issuedAt,
        expiresAt,
        targets,
        signal,
      );
      const ancestors = bound?.resolved.chain ?? [];
      const parent = ancestors[0];
      if (
        parent !== undefined &&
        (ancestors.length >= limits.maxDepth ||
          !parent.allowRedelegation ||
          ancestors.some((grant) => sameActor(grant.grantor.actor, recipient)))
      )
        forbidden();
      const grantor =
        bound?.record.executor ?? (await participant(scope, this.live, caller.actor, signal));
      const grant: GrantRecord = {
        formatVersion: 1,
        kind: "grant",
        id: grantId,
        revision: 1,
        issuedAt,
        expiresAt,
        grantor,
        recipient: await participant(scope, this.live, recipient, signal),
        clientId: caller.clientId,
        audience: caller.audience,
        targets,
        allowRedelegation,
        ...(parent === undefined ? {} : { parent: { id: parent.id, revision: parent.revision } }),
        ...(bound === undefined
          ? {}
          : { issuerExecution: { id: bound.record.id, revision: bound.record.revision } }),
        revoked: false,
      };
      const lineage = [grant, ...ancestors];
      for (const target of targets)
        await requireDelegatedTarget(
          this.live,
          scope,
          lineage,
          parent === undefined ? undefined : caller.execution,
          target,
          signal,
        );
      this.#checkLiveDeadline(expiresAt);
      await snapshot.put(grant, 0, () => this.#checkLiveDeadline(expiresAt));
      return receipt(grant);
    });
  }

  async restrictGrant(
    scope: Scope,
    command: RestrictGrant,
    signal: AbortSignal,
  ): Promise<OperationReceipt> {
    const expiresAt = command.expiresAt;
    const allowRedelegation = command.allowRedelegation;
    const targets = targetRefs(command.targets);
    if (!positive(expiresAt) || typeof allowRedelegation !== "boolean") invalid();
    return this.#changeGrant(
      scope,
      command,
      signal,
      ["restrict", String(expiresAt), String(allowRedelegation), ...targets.map(targetKey)],
      (grant) => {
        if (
          expiresAt <= grant.issuedAt ||
          expiresAt > grant.expiresAt ||
          (allowRedelegation && !grant.allowRedelegation) ||
          targets.some((target) => !includesTarget(grant.targets, target))
        )
          forbidden();
        return { ...grant, targets, expiresAt, allowRedelegation, revision: grant.revision + 1 };
      },
    );
  }

  async revokeGrant(
    scope: Scope,
    command: RevokeGrant,
    signal: AbortSignal,
  ): Promise<OperationReceipt> {
    return this.#changeGrant(scope, command, signal, ["revoke"], (grant) => ({
      ...grant,
      revision: grant.revision + 1,
      revoked: true,
    }));
  }

  async authorizeInstruction(
    scope: Scope,
    command: AuthorizeInstruction,
    signal: AbortSignal,
  ): Promise<OperationReceipt> {
    const { instructionId, operationId, expiresAt } = command;
    const caller = callerRef(command.caller);
    const executor = actorRef(command.executor);
    const target = targetRef(command.target);
    if (!identifier(instructionId) || !positive(expiresAt)) invalid();
    if (
      caller.actor.subject === executor.subject ||
      (caller.execution !== undefined && caller.execution.mode !== "independent")
    )
      forbidden();
    const digest = operationDigest(
      "authorize",
      instructionId,
      ...callerFields(caller),
      ...actorFields(executor),
      targetKey(target),
      String(expiresAt),
    );
    return this.#write(scope, operationId, digest, signal, async (snapshot) => {
      const issuedAt = this.#now();
      this.#deadline(issuedAt, expiresAt, this.#limits?.maxLifetimeMs);
      const bound = await this.#issuingCaller(
        snapshot,
        scope,
        caller,
        issuedAt,
        expiresAt,
        [target],
        signal,
      );
      const instruction: InstructionRecord = {
        formatVersion: 1,
        kind: "instruction",
        id: instructionId,
        revision: 1,
        issuedAt,
        expiresAt,
        initiator:
          bound?.record.executor ?? (await participant(scope, this.live, caller.actor, signal)),
        executor: await participant(scope, this.live, executor, signal),
        clientId: caller.clientId,
        audience: caller.audience,
        target,
        ...(bound === undefined
          ? {}
          : { issuerExecution: { id: bound.record.id, revision: bound.record.revision } }),
      };
      await this.#request(scope, instruction, signal, true);
      this.#checkLiveDeadline(expiresAt);
      await snapshot.put(instruction, 0, () => this.#checkLiveDeadline(expiresAt));
      return receipt(instruction);
    });
  }

  async bindExecution(
    scope: Scope,
    command: BindExecution,
    signal: AbortSignal,
  ): Promise<OperationReceipt> {
    const { operationId, expiresAt: requestedDeadline } = command;
    const evidence = executionEvidence(command.evidence);
    const targets = targetRefs(command.targets);
    if (!positive(requestedDeadline)) invalid();
    const digest = operationDigest(
      "bind",
      ...evidenceFields(evidence),
      String(requestedDeadline),
      ...targets.map(targetKey),
    );
    return this.#write(scope, operationId, digest, signal, async (snapshot) => {
      const issuedAt = this.#now();
      const resolved = await this.#resolve(snapshot, scope, evidence, issuedAt, signal);
      const expiresAt = Math.min(
        requestedDeadline,
        issuedAt + (this.#limits?.maxLifetimeMs ?? Number.MAX_SAFE_INTEGER),
      );
      this.#deadline(issuedAt, expiresAt);
      const parent = resolved.chain[0] ?? resolved.instruction;
      if (
        (resolved.instruction !== undefined &&
          requestedDeadline > resolved.instruction.expiresAt) ||
        (resolved.chain.length > 0 && requestedDeadline > lineageDeadline(resolved.chain))
      )
        forbidden();
      for (const target of targets) await this.#exercise(scope, evidence, resolved, target, signal);
      this.#checkLiveDeadline(expiresAt);
      const record: ExecutionRecord = {
        formatVersion: 1,
        kind: "execution",
        id: evidence.executionId,
        revision: 1,
        issuedAt,
        expiresAt,
        evidence,
        executor: resolved.executor,
        authority: resolved.authority,
        ...(resolved.instruction === undefined
          ? {}
          : { initiator: resolved.instruction.initiator.actor }),
        ...(parent === undefined
          ? {}
          : { reference: { id: parent.id, revision: parent.revision } }),
        targets,
      };
      await snapshot.put(record, 0, () => this.#checkLiveDeadline(expiresAt));
      return receipt(record);
    });
  }

  async verifyExecution(
    scope: Scope,
    evidence: ExecutionEvidence,
    signal: AbortSignal,
  ): Promise<ExecutionContext> {
    return this.#verify(scope, evidence, undefined, signal);
  }

  async checkExecution(
    scope: Scope,
    evidence: ExecutionEvidence,
    target: Target,
    signal: AbortSignal,
  ): Promise<ExecutionContext> {
    return this.#verify(scope, evidence, targetRef(target), signal);
  }

  async #verify(
    scope: Scope,
    input: ExecutionEvidence,
    target: Target | undefined,
    signal: AbortSignal,
  ): Promise<ExecutionContext> {
    validateScope(scope);
    const evidence = executionEvidence(input);
    const result = await this.store.read(scope, signal, async (snapshot) => {
      const { record, resolved } = await this.#bound(
        snapshot,
        scope,
        evidence,
        this.#now(),
        signal,
      );
      const effect = target ?? resolved.instruction?.target;
      if (effect !== undefined) {
        if (!includesTarget(record.targets, effect)) forbidden();
        await this.#exercise(scope, evidence, resolved, effect, signal);
      }
      checkCancellation(signal);
      const expiresAt = Math.min(
        record.expiresAt,
        lineageDeadline(resolved.chain),
        resolved.instruction?.expiresAt ?? Number.MAX_SAFE_INTEGER,
      );
      this.#checkLiveDeadline(expiresAt);
      return {
        executionId: record.id,
        mode: evidence.mode,
        actor: evidence.executor,
        authority: record.authority,
        ...(record.initiator === undefined ? {} : { initiator: record.initiator }),
        clientId: evidence.clientId,
        audience: evidence.audience,
        expiresAt,
        grantLineage: resolved.chain.map((grant) => ({ id: grant.id, revision: grant.revision })),
        ...(resolved.instruction === undefined ? {} : { instructionId: resolved.instruction.id }),
      };
    });
    this.#checkLiveDeadline(result.expiresAt);
    return result;
  }

  async #bound(
    snapshot: Snapshot,
    scope: Scope,
    evidence: ExecutionEvidence,
    now: number,
    signal: AbortSignal,
  ): Promise<Bound> {
    checkCancellation(signal);
    const record = await snapshot.get("execution", evidence.executionId);
    if (
      record === undefined ||
      !identicalProof(evidence, record.evidence) ||
      record.issuedAt > now ||
      record.expiresAt <= now
    )
      forbidden();
    const resolved = await this.#resolve(snapshot, scope, evidence, now, signal);
    const reference = resolved.chain[0] ?? resolved.instruction;
    const initiator = resolved.instruction?.initiator.actor;
    if (
      resolved.executor.generation !== record.executor.generation ||
      !sameActor(resolved.authority, record.authority) ||
      (reference === undefined) !== (record.reference === undefined) ||
      (reference !== undefined &&
        (record.reference!.id !== reference.id ||
          record.reference!.revision > reference.revision)) ||
      (initiator === undefined) !== (record.initiator === undefined) ||
      (initiator !== undefined && !sameActor(initiator, record.initiator!))
    )
      forbidden();
    return { record, resolved };
  }

  async #resolve(
    snapshot: Snapshot,
    scope: Scope,
    evidence: ExecutionEvidence,
    now: number,
    signal: AbortSignal,
  ): Promise<Resolved> {
    if (evidence.mode === "delegated") {
      const chain = await activeChain(
        snapshot,
        scope,
        this.live,
        evidence.authorityId!,
        evidence.audience,
        this.#delegation().maxDepth,
        now,
        signal,
        this.#issuingAgent,
      );
      const executor = chain[0]!.recipient;
      if (!sameActor(evidence.executor, executor.actor)) forbidden();
      return { executor, authority: chain.at(-1)!.grantor.actor, chain };
    }
    if (evidence.mode === "instructed") {
      const instruction = await snapshot.get("instruction", evidence.authorityId!);
      if (
        instruction === undefined ||
        now < instruction.issuedAt ||
        instruction.expiresAt <= now ||
        evidence.audience !== instruction.audience ||
        !sameActor(evidence.executor, instruction.executor.actor)
      )
        forbidden();
      if (instruction.initiator.actor.subject === instruction.executor.actor.subject) unavailable();
      await recheckParticipant(scope, this.live, instruction.initiator, signal);
      await recheckParticipant(scope, this.live, instruction.executor, signal);
      await requireIssuingExecution(
        snapshot,
        { ...instruction, issuer: instruction.initiator, targets: [instruction.target] },
        signal,
        this.#issuingAgent,
      );
      return {
        executor: instruction.executor,
        authority: evidence.executor,
        chain: [],
        instruction,
      };
    }
    const executor = await participant(scope, this.live, evidence.executor, signal);
    return { executor, authority: evidence.executor, chain: [] };
  }

  async #exercise(
    scope: Scope,
    evidence: ExecutionEvidence,
    resolved: Resolved,
    target: Target,
    signal: AbortSignal,
  ): Promise<void> {
    const { executor, clientId, audience, mode } = evidence;
    if (mode === "delegated") {
      await requireDelegatedTarget(this.live, scope, resolved.chain, evidence, target, signal);
      return;
    }
    const check = {
      actor: executor,
      subject: executor,
      authority: executor,
      clientId,
      audience,
      target,
    };
    if (resolved.instruction !== undefined) {
      if (targetKey(target) !== targetKey(resolved.instruction.target)) forbidden();
      await this.#request(scope, resolved.instruction, signal);
    } else {
      await requireAuthority(this.live, scope, { ...check, purpose: "independent" }, signal);
    }
    await requireAuthority(
      this.live,
      scope,
      {
        ...check,
        purpose: "exercise",
        ...(resolved.instruction === undefined
          ? {}
          : { initiator: resolved.instruction.initiator.actor }),
      },
      signal,
    );
  }

  async #request(
    scope: Scope,
    instruction: InstructionRecord,
    signal: AbortSignal,
    issuing = false,
  ): Promise<void> {
    const { initiator, executor, clientId, audience, target } = instruction;
    const check = { actor: initiator.actor, subject: initiator.actor, clientId, audience, target };
    if (instruction.issuerExecution !== undefined) {
      const ownTask = { ...check, authority: initiator.actor };
      await requireAuthority(this.live, scope, { ...ownTask, purpose: "independent" }, signal);
      if (issuing && initiator.actor.kind === "agent")
        await requireAuthority(this.live, scope, { ...ownTask, purpose: "exercise" }, signal);
    }
    await requireAuthority(
      this.live,
      scope,
      { ...check, purpose: "request", authority: executor.actor, recipient: executor.actor },
      signal,
    );
  }

  async #issuingCaller(
    snapshot: Snapshot,
    scope: Scope,
    caller: Caller,
    issuedAt: number,
    expiresAt: number,
    targets: readonly Target[],
    signal: AbortSignal,
  ): Promise<Bound | undefined> {
    if (caller.execution === undefined) return undefined;
    const bound = await this.#bound(snapshot, scope, caller.execution, issuedAt, signal);
    if (
      expiresAt > Math.min(bound.record.expiresAt, lineageDeadline(bound.resolved.chain)) ||
      targets.some((target) => !includesTarget(bound.record.targets, target))
    )
      forbidden();
    await requireLiveIssuingAgent(bound.record.evidence, signal, this.#issuingAgent);
    return bound;
  }

  async #checkGrantManager(
    snapshot: Snapshot,
    scope: Scope,
    caller: Caller,
    grant: GrantRecord,
    signal: AbortSignal,
  ): Promise<(() => void) | undefined> {
    if (grant.issuerExecution === undefined) {
      if (
        caller.execution !== undefined ||
        caller.actor.kind === "agent" ||
        grant.parent !== undefined
      )
        forbidden();
      await recheckParticipant(scope, this.live, grant.grantor, signal);
      return undefined;
    }
    const evidence = caller.execution;
    if (evidence?.executionId !== grant.issuerExecution.id) forbidden();
    const now = this.#now();
    const bound = await this.#bound(snapshot, scope, evidence, now, signal);
    await requireIssuingExecution(
      snapshot,
      { ...grant, issuer: grant.grantor },
      signal,
      this.#issuingAgent,
    );
    const deadline = Math.min(bound.record.expiresAt, lineageDeadline(bound.resolved.chain));
    this.#deadline(now, deadline);
    return () => this.#checkLiveDeadline(deadline);
  }

  #changeGrant(
    scope: Scope,
    command: RevokeGrant,
    signal: AbortSignal,
    payload: [string, ...string[]],
    change: (grant: GrantRecord) => GrantRecord,
  ): Promise<OperationReceipt> {
    this.#delegation();
    const { grantId, operationId, expectedRevision } = command;
    const caller = callerRef(command.caller);
    const [tag, ...fields] = payload;
    if (!identifier(grantId) || !positive(expectedRevision)) invalid();
    const digest = operationDigest(
      tag,
      grantId,
      ...callerFields(caller),
      String(expectedRevision),
      ...fields,
    );
    return this.#write(scope, operationId, digest, signal, async (snapshot) => {
      const grant = await snapshot.get("grant", grantId);
      if (
        grant === undefined ||
        grant.audience !== caller.audience ||
        !sameActor(caller.actor, grant.grantor.actor)
      )
        forbidden();
      const checkDeadline = await this.#checkGrantManager(snapshot, scope, caller, grant, signal);
      if (grant.revision !== expectedRevision || grant.revoked) throw new HeimdallError("conflict");
      if (!positive(grant.revision + 1)) unavailable();
      const revised = change(grant);
      await snapshot.put(revised, expectedRevision, checkDeadline);
      return receipt(revised);
    });
  }

  #write(
    scope: Scope,
    operationId: string,
    digest: string,
    signal: AbortSignal,
    action: Parameters<Store["write"]>[4],
  ): Promise<OperationReceipt> {
    validateScope(scope);
    if (!identifier(operationId)) invalid();
    checkCancellation(signal);
    return this.store.write(scope, operationId, digest, signal, action);
  }

  #delegation(): Limits {
    if (this.#limits === undefined) forbidden();
    return this.#limits;
  }

  #now(): number {
    const now = this.#clock();
    if (!positive(now)) unavailable();
    return now;
  }

  #checkLiveDeadline(expiresAt: number): void {
    this.#deadline(this.#now(), expiresAt);
  }

  #deadline(now: number, expiresAt: number, maxLifetimeMs?: number): void {
    if (expiresAt <= now || (maxLifetimeMs !== undefined && expiresAt - now > maxLifetimeMs))
      forbidden();
  }
}
