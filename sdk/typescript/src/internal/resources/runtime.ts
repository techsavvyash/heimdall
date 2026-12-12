import { bounded } from "../cancellation.js";
import { HeimdallError, checkCancellation, redactError } from "../errors.js";
import {
  author,
  canonicalUser,
  digest,
  edge,
  generation,
  generationSubject,
  hashText,
  kind,
  layoutPin,
  operationKey,
  operationPin,
  parent,
  requestDigest,
  timestamp,
  token,
  validDefinition,
  validRef,
  validScope,
  validateCommand,
  workspaceMembers,
} from "./state.js";
import type {
  Command,
  Consult,
  Definition,
  Mutation,
  MutationAudit,
  Operation,
  Options,
  Receipt,
  ResourceRef,
  Tuple,
} from "./types.js";

type ExpectedEdge = { tuple: Tuple; present: boolean; change: boolean };

function unavailable(): never {
  throw new HeimdallError("unavailable");
}

function transport<T>(callback: () => Promise<T>, signal: AbortSignal): Promise<T> {
  return bounded(callback, signal).catch((error: unknown) => {
    if (error instanceof HeimdallError) throw redactError(error);
    return unavailable();
  });
}
function outcome(operationId: string): never {
  throw new HeimdallError("outcome_unknown", operationId);
}
function receipt(operation: Operation): Receipt {
  if (operation.state !== "completed") return outcome(operation.operationId);
  return { status: "confirmed", operationId: operation.operationId };
}

export function validRecoveryRequest(
  workspace: string,
  operationId: string,
  proof: string,
): boolean {
  return (
    token(workspace) &&
    digest(operationId) &&
    typeof proof === "string" &&
    !!proof &&
    proof.isWellFormed() &&
    Buffer.byteLength(proof) <= 4096
  );
}

export function createResourceRuntime(options: Options) {
  if (
    !options ||
    !validScope(options.scope) ||
    !options.store ||
    [
      options.graph?.has,
      options.graph?.check,
      options.graph?.write,
      options.lookup,
      options.definition,
      options.generation,
      options.member,
      options.authorize,
      options.audit,
      options.verifyQuiescence,
    ].some((entry) => typeof entry !== "function") ||
    (options.now !== undefined && typeof options.now !== "function")
  )
    throw new HeimdallError("invalid_argument");
  const scope = Object.freeze({ ...options.scope });
  const {
    store,
    graph,
    definition,
    lookup,
    generation: readGeneration,
    member,
    authorize,
  } = options;
  const clock = options.now ?? Date.now;

  function configured(type: string): Definition {
    const value = definition(type);
    if (!value || !validDefinition(value, type)) throw new HeimdallError("invalid_argument");
    return value;
  }

  function now(): number {
    const time = clock();
    if (!timestamp(time)) return unavailable();
    return time;
  }

  async function current(resource: ResourceRef, signal: AbortSignal): Promise<string | null> {
    const value = await transport(() => lookup(resource, signal), signal);
    if (value !== null && !token(value)) return unavailable();
    return value;
  }

  async function lifetime(workspaceId: string, user: string, signal: AbortSignal): Promise<number> {
    const value = await transport(() => readGeneration(workspaceId, user, signal), signal);
    if (value === 0) throw new HeimdallError("forbidden");
    if (!generation(value)) return unavailable();
    const present = await transport(() => member(workspaceId, user, signal), signal);
    if (present === false) throw new HeimdallError("forbidden");
    if (present !== true) return unavailable();
    return value;
  }

  async function gate(workspaceId: string, signal: AbortSignal) {
    const value = await store.gate(scope, workspaceId, signal);
    if (value?.blocked) return unavailable();
    return value?.lifecycle === "active" ? value : null;
  }

  async function audit(
    operationId: string,
    command: Command,
    stage: MutationAudit["stage"],
    actor: string,
    signal: AbortSignal,
  ) {
    try {
      await bounded(
        () =>
          options.audit(
            Object.freeze({
              operationId,
              action: `resource.${command.kind}`,
              stage,
              status: stage === "intent" ? "dispatching" : "confirmed",
              resource: command.resource,
              actor,
            }),
            signal,
          ),
        signal,
      );
    } catch {
      // A dispatched operation stays gated even when its audit sink fails.
      if (signal.aborted && stage !== "intent") return outcome(operationId);
      if (stage === "intent") checkCancellation(signal);
      throw new HeimdallError("audit_unavailable", operationId);
    }
  }

  async function matches(tuple: Tuple, signal: AbortSignal, evaluated = false): Promise<boolean> {
    const value = await transport(
      () => (evaluated ? graph.check(tuple, signal) : graph.has(tuple, signal)),
      signal,
    );
    if (typeof value !== "boolean") return unavailable();
    return value;
  }

  function expected(command: Command, def: Definition): ExpectedEdge[] {
    const { resource, kind: effect, relation, edgeSubject, actor } = command;
    const createsAuthor = effect === "initialize" && def.creatorRelation !== undefined;
    const result = [
      {
        tuple: parent(scope, resource, def),
        present: effect !== "retire",
        change: effect === "initialize" || effect === "retire",
      },
    ];
    if (createsAuthor)
      result.push({ tuple: author(scope, resource, def, actor), present: true, change: true });
    if (relation !== null && edgeSubject !== null)
      result.push({
        tuple: edge(scope, resource, def, relation, edgeSubject),
        present: effect !== "revoke",
        change: true,
      });
    return result;
  }

  async function readback(edges: ExpectedEdge[], signal: AbortSignal): Promise<void> {
    for (const edge of edges) {
      if ((await matches(edge.tuple, signal)) !== edge.present) return unavailable();
    }
  }

  async function plan(edges: ExpectedEdge[], fresh: boolean, signal: AbortSignal) {
    const writes: Tuple[] = [];
    const deletes: Tuple[] = [];
    for (const edge of edges) {
      const observed = await matches(edge.tuple, signal);
      if (fresh && observed) throw new HeimdallError("conflict");
      if (!edge.change && observed !== edge.present) return unavailable();
      if (edge.change && observed !== edge.present)
        (edge.present ? writes : deletes).push(edge.tuple);
    }
    return { writes, deletes };
  }

  async function evaluate(
    input: ResourceRef,
    evaluatePolicy: (consult: Consult) => Promise<boolean>,
    signal: AbortSignal,
  ): Promise<boolean> {
    if (!validRef(input)) throw new HeimdallError("invalid_argument");
    const ref = Object.freeze({ workspaceId: input.workspaceId, type: input.type, id: input.id });
    const def = configured(ref.type);
    const instant = now();
    const before = await gate(ref.workspaceId, signal);
    if (!before) return false;
    const incarnation = await current(ref, signal);
    if (incarnation === null) return false;
    const resource = Object.freeze({ ...ref, incarnation });
    const record = await store.incarnation(scope, resource, signal);
    if (!record || record.retired) return false;
    if (
      record.pin !== layoutPin(scope, ref.workspaceId, def) ||
      (def.creatorRelation === undefined) !== (record.creator === null) ||
      !(await matches(parent(scope, resource, def), signal))
    )
      return unavailable();

    const consult: Consult = Object.freeze({
      resource,
      nowMillis: instant,
      ...(def.creatorRelation === undefined ? {} : { creatorRelation: def.creatorRelation }),
      async relation(relation: string, user: string, lifetime: number, historical = false) {
        if (!canonicalUser(user) || !Object.hasOwn(def.relations, relation))
          throw new HeimdallError("invalid_argument");
        const mapping = def.relations[relation]!;
        if (historical) {
          if (relation !== def.creatorRelation || record.creator === null)
            throw new HeimdallError("invalid_argument");
          if (!(await matches(author(scope, resource, def, record.creator), signal)))
            return unavailable();
          return user === record.creator || matches(author(scope, resource, def, user), signal);
        }
        if (!generation(lifetime)) throw new HeimdallError("invalid_argument");
        const subject =
          mapping.kind === "user"
            ? generationSubject(scope, ref.workspaceId, user, lifetime)
            : workspaceMembers(ref.workspaceId);
        const assignment = await store.assignment(scope, resource, relation, subject, signal);
        if (!assignment || (assignment.expiresAt !== null && instant >= assignment.expiresAt))
          return false;
        // A userset must be proven on this particular record, then evaluated for the caller.
        if (!(await matches(edge(scope, resource, def, relation, subject), signal))) return false;
        return (
          mapping.kind === "user" ||
          matches(edge(scope, resource, def, relation, user), signal, true)
        );
      },
    });
    const allowed = await transport(() => evaluatePolicy(consult), signal);
    if (typeof allowed !== "boolean") return unavailable();
    if (allowed && (await current(ref, signal)) !== incarnation) return false;
    const after = await gate(ref.workspaceId, signal);
    if (!after || after.revision !== before.revision) return unavailable();
    return allowed;
  }

  async function resolve(
    workspaceId: string,
    type: string,
    incarnation: string,
    signal: AbortSignal,
  ): Promise<ResourceRef | null> {
    if (!validRef({ workspaceId, type, id: incarnation }))
      throw new HeimdallError("invalid_argument");
    configured(type);
    if (!(await gate(workspaceId, signal))) return null;
    const id = await store.businessId(scope, workspaceId, type, incarnation, signal);
    if (id === null) return null;
    const ref = Object.freeze({ workspaceId, type, id });
    const matches = await evaluate(
      ref,
      async (consult) => consult.resource.incarnation === incarnation,
      signal,
    );
    return matches ? ref : null;
  }

  async function mutate(
    input: ResourceRef,
    inputRequest: Mutation,
    signal: AbortSignal,
  ): Promise<Receipt> {
    if (!validRef(input) || !inputRequest) throw new HeimdallError("invalid_argument");
    const ref = Object.freeze({ workspaceId: input.workspaceId, type: input.type, id: input.id });
    const request = Object.freeze({ ...inputRequest });
    const {
      kind: effect,
      incarnation,
      actor,
      idempotencyKey,
      relation,
      target,
      expiresAt,
    } = request;
    if (
      !kind(effect) ||
      !token(incarnation) ||
      !canonicalUser(actor) ||
      typeof idempotencyKey !== "string" ||
      !idempotencyKey ||
      !idempotencyKey.isWellFormed() ||
      Buffer.byteLength(idempotencyKey) > 256 ||
      (expiresAt !== undefined && !timestamp(expiresAt))
    )
      throw new HeimdallError("invalid_argument");
    const def = configured(ref.type);
    const mapping =
      relation === undefined || !Object.hasOwn(def.relations, relation)
        ? undefined
        : def.relations[relation];
    const creatorRelation = def.creatorRelation ?? null;
    const relationChange = effect === "grant" || effect === "revoke";
    if (
      (relationChange &&
        (!mapping ||
          relation === creatorRelation ||
          (mapping.kind === "user" ? !canonicalUser(target) : target !== undefined))) ||
      (!relationChange && (relation !== undefined || target !== undefined)) ||
      (expiresAt !== undefined &&
        effect !== "grant" &&
        (effect !== "initialize" || creatorRelation === null))
    )
      throw new HeimdallError("invalid_argument");

    const resource = Object.freeze({ ...ref, incarnation });
    const layout = layoutPin(scope, ref.workspaceId, def);
    const binding = operationPin(scope, layout);
    const operationId = operationKey(scope, request);
    const fingerprint = requestDigest(operationId, ref, request, binding);
    const prior = await store.find(scope, operationId, signal);
    if (prior) {
      if (prior.requestDigest !== fingerprint) throw new HeimdallError("conflict");
      validateCommand(prior.command, scope, def);
      return receipt(prior);
    }
    if (expiresAt !== undefined && expiresAt <= now()) throw new HeimdallError("invalid_argument");
    const before = await gate(ref.workspaceId, signal);
    if (!before) throw new HeimdallError("forbidden");
    const actorGeneration = await lifetime(ref.workspaceId, actor, signal);
    if ((await current(ref, signal)) !== incarnation) throw new HeimdallError("forbidden");
    const record = await store.incarnation(scope, resource, signal);
    if (effect === "initialize") {
      if (record) throw new HeimdallError("conflict");
    } else {
      if (!record || record.retired) throw new HeimdallError("forbidden");
      if (record.pin !== layout) return unavailable();
    }

    const createsAuthor = effect === "initialize" && creatorRelation !== null;
    const targetGeneration =
      target === undefined ? null : await lifetime(ref.workspaceId, target, signal);
    let edgeSubject: string | null = null;
    if (createsAuthor)
      edgeSubject = generationSubject(scope, ref.workspaceId, actor, actorGeneration);
    else if (target !== undefined && targetGeneration !== null)
      edgeSubject = generationSubject(scope, ref.workspaceId, target, targetGeneration);
    else if (mapping?.kind === "workspace_members") edgeSubject = workspaceMembers(ref.workspaceId);

    const command: Command = Object.freeze({
      resource,
      kind: effect,
      actor,
      actorGeneration,
      target: target ?? null,
      targetGeneration,
      relation: createsAuthor ? creatorRelation : (relation ?? null),
      manage: mapping?.manage ?? null,
      creatorRelation,
      expiresAt: expiresAt ?? null,
      edgeSubject,
      pin: layout,
      operationPin: binding,
    });
    validateCommand(command, scope, def);
    const allowed = await transport(() => authorize(command, signal), signal);
    if (allowed === false) throw new HeimdallError("forbidden");
    if (allowed !== true) return unavailable();
    const edges = expected(command, def);
    const { writes, deletes } = await plan(edges, effect === "initialize", signal);
    await audit(operationId, command, "intent", actor, signal);

    let reservation: Awaited<ReturnType<Options["store"]["reserve"]>>;
    try {
      reservation = await store.reserve(
        scope,
        before.revision,
        operationId,
        fingerprint,
        command,
        signal,
      );
    } catch (error) {
      if (error instanceof HeimdallError && error.code === "outcome_unknown")
        return outcome(operationId);
      throw error;
    }
    if (!reservation.claimed) return receipt(reservation.operation);
    const operation = reservation.operation;
    try {
      if (writes.length + deletes.length > 0)
        await transport(() => graph.write(writes, deletes, signal), signal);
      await readback(edges, signal);
      await store.confirm(scope, operation, null, signal);
    } catch {
      return outcome(operationId);
    }
    await audit(operationId, command, "completion", actor, signal);
    try {
      await store.complete(scope, operation, signal);
    } catch {
      return outcome(operationId);
    }
    return { operationId, status: "confirmed" };
  }

  async function recover(
    workspace: string,
    operationId: string,
    operator: string,
    proof: string,
    signal: AbortSignal,
  ): Promise<Receipt> {
    if (!validRecoveryRequest(workspace, operationId, proof) || !canonicalUser(operator))
      throw new HeimdallError("invalid_argument");
    const operation = await store.find(scope, operationId, signal, workspace);
    if (!operation || operation.command.resource.workspaceId !== workspace)
      throw new HeimdallError("not_found");
    const command = operation.command;
    const def = configured(command.resource.type);
    validateCommand(command, scope, def);
    const context = Object.freeze({
      scope,
      operationId,
      gateRevision: operation.gateRevision,
      operator,
      resource: Object.freeze({ ...command.resource }),
      kind: command.kind,
    });
    if ((await transport(() => options.verifyQuiescence(context, proof, signal), signal)) !== true)
      return unavailable();
    if (operation.state === "completed") return receipt(operation);
    // Recovery never guesses whether an absent/mismatched edge should be (re)written.
    await readback(expected(command, def), signal);
    await store.confirm(scope, operation, hashText(proof), signal);
    await audit(operationId, command, "recovery", operator, signal);
    await store.complete(scope, operation, signal);
    return { operationId, status: "confirmed" };
  }

  return Object.freeze({
    ready: (signal: AbortSignal) => store.ready(signal),
    evaluate,
    resolve,
    mutate,
    recover,
  });
}
