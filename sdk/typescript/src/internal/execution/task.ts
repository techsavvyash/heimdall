import type { DecisionActor, ExecutionPrincipal } from "../../runtime.js";
import type { ExecutionIdentity } from "../audited-authentication.js";
import { bounded, known } from "../audited-decision.js";
import { checkCancellation, HeimdallError } from "../errors.js";
import { identifier, invalid, forbidden, targetRefs } from "../delegation/validation.js";
import type { Engine } from "../delegation/engine.js";
import type { ExecutionEvidence, OperationReceipt, Scope } from "../delegation/types.js";
import { verifySource, snapshotCredential, type Proof, type ProofSources } from "./proof-source.js";
import { recordBinding, executionAudit, type AuditOptions } from "./task-audit.js";
import { checkTaskContext } from "./task-context.js";
import type { ExecutionCredential, Executions } from "./types.js";

type Ports = ProofSources & AuditOptions & { engine: Engine };
async function identity(
  ports: Ports,
  scope: Scope,
  proof: Proof,
  signal: AbortSignal,
): Promise<ExecutionIdentity> {
  const { engine } = ports;
  const { assignment: a, evidence } = proof;
  const current = await engine.verifyExecution(scope, evidence, signal);
  const result: ExecutionIdentity = {
    actor: a.actor,
    executionId: evidence.executionId,
    authority: current.authority,
    ...(current.initiator ? { initiator: current.initiator } : {}),
    expiresAt: Math.min(current.expiresAt, a.expiresAt),
    audit: executionAudit(proof, current),
    async check(workspaceId, authorized, s) {
      if (workspaceId !== scope.workspaceId) forbidden();
      await proof.current(s, authorized);
      const verified = await engine.verifyExecution(scope, evidence, s);
      checkTaskContext(current, verified, s);
    },
    async allows(target, s) {
      try {
        const verified = await engine.checkExecution(scope, evidence, target, s);
        checkTaskContext(current, verified, s);
        return true;
      } catch (error) {
        if (error instanceof HeimdallError && error.code === "forbidden") return false;
        throw error;
      }
    },
  };
  return result;
}
type Placement = { operationId: string; dispatched: boolean; result?: OperationReceipt };
async function bind(
  ports: Ports,
  scope: Scope,
  proof: Proof,
  operationId: string,
  signal: AbortSignal,
  placement: Placement,
) {
  const finish = await recordBinding(ports, scope, proof, operationId);
  let result: ExecutionIdentity;
  try {
    const a = proof.assignment;
    const assignment = Object.freeze({
      actor: Object.freeze({ ...a.actor }),
      workspaceId: a.workspaceId,
      clientId: a.clientId,
      audience: a.audience,
      workloadId: a.workloadId,
      executionId: a.executionId,
      mode: a.mode,
      expiresAt: a.expiresAt,
      ...(a.authorityReference ? { authorityReference: a.authorityReference } : {}),
      ...(a.credentialId ? { credentialId: a.credentialId } : {}),
      ...(a.spiffeId ? { spiffeId: a.spiffeId } : {}),
    });
    const policy = await bounded((s) => ports.options.resolveTask(assignment, s), signal);
    if (!policy) forbidden();
    const { expiresAt } = policy;
    const targets = targetRefs(policy.targets);
    if (expiresAt > a.expiresAt) forbidden();
    await proof.current(signal);
    checkCancellation(signal);
    placement.dispatched = true;
    try {
      placement.result = await ports.engine.bindExecution(
        scope,
        { operationId, evidence: proof.evidence, targets, expiresAt },
        signal,
      );
    } catch (error) {
      if (error instanceof HeimdallError && error.code !== "outcome_unknown")
        placement.dispatched = false;
      throw error;
    }
    result = await identity(ports, scope, proof, signal);
    await proof.current(signal);
  } catch (error) {
    const failure = known(error);
    await finish(failure);
    throw error instanceof HeimdallError ? error : failure;
  }
  await finish();
  return result;
}
export function createExecutions(ports: Ports) {
  const evidence = new WeakMap<DecisionActor, ExecutionEvidence>();
  async function resolve(input: ExecutionCredential, signal: AbortSignal, binding?: Placement) {
    if (!(signal instanceof AbortSignal)) invalid();
    let credential: ExecutionCredential | undefined;
    try {
      credential = snapshotCredential(input);
    } catch {
      /* The audited resolver records this refusal. */
    }
    let verified: ExecutionEvidence | undefined;
    const actor = (await ports.auth.verifyExecution(async (s) => {
      try {
        if (!credential) throw new HeimdallError("unauthenticated");
        const proof = await verifySource(ports, credential, s);
        const scope = {
          productId: ports.scope.productId,
          environment: ports.scope.environment,
          workspaceId: proof.assignment.workspaceId,
        };
        verified = proof.evidence;
        return binding
          ? await bind(ports, scope, proof, binding.operationId, s, binding)
          : await identity(ports, scope, proof, s);
      } catch (error) {
        if (error instanceof HeimdallError) throw error;
        checkCancellation(s);
        throw new HeimdallError("unavailable");
      }
    }, signal)) as ExecutionPrincipal;
    if (!verified) throw new HeimdallError("unauthenticated");
    evidence.set(actor, verified);
    return actor;
  }
  const api: Executions = {
    async bind(input, command, request) {
      const operationId = command?.operationId;
      if (!identifier(operationId)) invalid();
      const placement: Placement = { operationId, dispatched: false };
      try {
        await resolve(input, request?.signal, placement);
      } catch (error) {
        if (
          placement.dispatched ||
          (error instanceof HeimdallError && error.code === "outcome_unknown")
        )
          throw new HeimdallError("outcome_unknown", operationId);
        throw error;
      }
      const { result } = placement;
      if (!result) throw new HeimdallError("outcome_unknown", operationId);
      return Object.freeze({ ...result });
    },
    authenticate: (input, request) => resolve(input, request?.signal),
  };
  return { api: Object.freeze(api), evidence: (actor: DecisionActor) => evidence.get(actor) };
}
