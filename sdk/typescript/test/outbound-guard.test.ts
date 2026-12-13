import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import {
  createGuard,
  type GuardActor,
  type GuardAuthorization,
  type GuardAuthorize,
  type GuardCheck,
  type GuardEffect,
  type GuardEvidence,
  type GuardIdentity,
  type GuardRequest,
  type GuardResolution,
  type GuardResource,
  type GuardScope,
  type GuardedOperation,
  type Operation,
} from "../src/guard.js";
import { HeimdallError } from "../src/internal/errors.js";
import type { DecisionActor } from "../src/runtime.js";

type Delivery = { revision: number; path: string[]; labels: Record<string, boolean> };
type Run = {
  name: string;
  change?: string;
  denyAction?: boolean;
  denyCheck?: string;
  unverified?: boolean;
  authAge?: number;
  noAuthTime?: boolean;
  emptyChecks?: boolean;
  noEvaluation?: boolean;
  audit?: string;
  rawUrl?: boolean;
  approval?: string;
  task?: string;
  cancel?: string;
  provider?: string;
  mutateAfterAudit?: boolean;
  allow?: boolean;
  error?: string;
  reads: number;
  calls?: number;
};

const fixture = JSON.parse(
  readFileSync(new URL("../../../contracts/fixtures/outbound-guard.json", import.meta.url), "utf8"),
) as {
  scope: GuardScope;
  action: string;
  operationKey: string;
  operationId: string;
  effectDigest: string;
  decisionDigest: string;
  nowMillis: number;
  identity: GuardIdentity;
  effect: GuardEffect;
  delivery: Delivery;
  runs: Run[];
};

const caller = Object.freeze({}) as DecisionActor;
const productRefusal = new Error("provider_refused");

function evaluate(run: Run) {
  const controller = new AbortController();
  const request: GuardRequest = { operationKey: fixture.operationKey, signal: controller.signal };
  if (run.cancel === "before") controller.abort();
  let reads = 0;
  let dispatches = 0;
  let approvals = 0;
  let taskChecks = 0;
  let audited = false;
  let latest: GuardResolution<Delivery> | undefined;
  const taskActor: GuardActor = { kind: "agent", issuer: "https://id.example", subject: "worker" };
  const identity: GuardIdentity = run.task
    ? {
        actor: taskActor,
        authority: fixture.identity.actor,
        mode: "delegated",
        executionId: "queued_task",
      }
    : fixture.identity;
  const verify = (evidence: GuardEvidence) => {
    expect(evidence.identity).toEqual(identity);
    expect(evidence.operationId).toBe(fixture.operationId);
    expect(evidence.effect.destinationId).toBe(fixture.effect.destinationId);
    expect(evidence.scope).toEqual(fixture.scope);
  };
  const operation: Operation<object, Delivery, string> = {
    action: fixture.action,
    recentAuthMaxAgeMs: 1000,
    async resolve(input, scope, signal) {
      expect(input).toEqual({ mode: "ignored", action: "weak_action" });
      expect(scope).toEqual(fixture.scope);
      expect(signal.aborted).toBe(false);
      reads++;
      let effect = structuredClone(fixture.effect);
      const delivery = structuredClone(fixture.delivery);
      if (run.rawUrl) effect = { ...effect, destinationId: "https://example.invalid/private" };
      if (reads === 2) {
        switch (run.change) {
          case "account":
            effect = { ...effect, accountId: "public_account" };
            break;
          case "connection":
            effect = { ...effect, connectionId: "new_connection" };
            break;
          case "generation":
            effect = { ...effect, connectionGeneration: 8 };
            break;
          case "destination":
            effect = { ...effect, destinationId: "channel_public" };
            break;
          case "content":
            effect = { ...effect, contentDigest: "d".repeat(64) };
            break;
          case "incarnation":
            effect = { ...effect, resource: { ...effect.resource, incarnation: "new_inc" } };
            break;
          case "delivery":
            delivery.revision++;
            break;
          case "facts":
            effect = { ...effect, factsDigest: "e".repeat(64) };
            break;
        }
      }
      latest = { effect, delivery };
      return latest;
    },
    requireAll(resolved): GuardCheck[] {
      return run.emptyChecks
        ? []
        : [
            {
              permission: "export",
              resource: resolved.effect.resource,
              attributes: { "resource.visible": true },
            },
            {
              permission: "use",
              resource: {
                type: "connection",
                id: resolved.effect.connectionId,
                incarnation: "connection_gen_7",
              },
            },
            {
              permission: "post",
              resource: {
                type: "channel",
                id: resolved.effect.destinationId,
                incarnation: "channel_inc_1",
              },
            },
          ];
    },
    approval(evidence) {
      verify(evidence);
      approvals++;
      return run.approval !== "denied" && (run.approval !== "withdrawn" || approvals === 1);
    },
    ...(run.task === "unregistered"
      ? {}
      : {
          taskBinding(evidence: GuardEvidence) {
            verify(evidence);
            taskChecks++;
            expect(evidence.identity.executionId).toBe("queued_task");
            return run.task !== "denied" && (run.task !== "revoked" || taskChecks === 1);
          },
        }),
    execute(resolved, evidence, signal) {
      expect(audited).toBe(true);
      expect(signal).toBe(controller.signal);
      expect(resolved.effect).toEqual(fixture.effect);
      expect(resolved.delivery).toEqual(fixture.delivery);
      verify(evidence);
      dispatches++;
      if (run.provider === "timeout") throw new HeimdallError("deadline_exceeded", "untrusted_id");
      if (run.provider === "refused") throw productRefusal;
      return "accepted";
    },
  };
  const authorize: GuardAuthorize = async (actor, binding, confirm, signal) => {
    expect(actor).toBe(caller);
    expect(signal).toBe(controller.signal);
    expect(binding).toEqual({
      scope: fixture.scope,
      action: fixture.action,
      operationId: fixture.operationId,
    });
    if (run.unverified) throw new HeimdallError("unauthenticated");
    if (run.audit === "requested") throw new HeimdallError("audit_unavailable");
    if (run.denyAction) return false;
    if (run.noEvaluation) return true;
    const authorization: GuardAuthorization = {
      identity,
      signal,
      now: () => fixture.nowMillis,
      ...(run.noAuthTime ? {} : { authenticatedAt: fixture.nowMillis - (run.authAge ?? 1000) }),
      check: async (check) => {
        expect(check.resource).toBeDefined();
        return {
          allowed: check.permission !== run.denyCheck,
          bindingDigest: (reads === 2 && run.change === "checked" ? "f" : "c").repeat(64),
        };
      },
    };
    const evidence = await confirm(authorization);
    verify(evidence);
    expect(evidence.effectDigest).toBe(fixture.effectDigest);
    expect(evidence.decisionDigest).toBe(fixture.decisionDigest);
    if (run.audit === "completed") throw new HeimdallError("audit_unavailable");
    audited = true;
    if (run.mutateAfterAudit) latest!.delivery.revision = 99;
    if (run.cancel === "audited") controller.abort();
    return true;
  };
  const guarded: GuardedOperation<object, string> = createGuard(
    fixture.scope,
    operation,
    authorize,
  );
  return {
    run: () => guarded(caller, { mode: "ignored", action: "weak_action" }, request),
    counts: () => ({ reads, dispatches }),
  };
}

test.each(fixture.runs)("outbound $name", async (run) => {
  const execute = evaluate(run);
  const outcome = await execute.run().then(
    (value) => ({ value }),
    (error: unknown) =>
      error instanceof HeimdallError
        ? {
            code: error.code,
            ...(error.operationId === undefined ? {} : { operationId: error.operationId }),
          }
        : error === productRefusal
          ? { code: "provider_refused" }
          : Promise.reject(error),
  );
  expect(outcome).toEqual(
    run.allow
      ? { value: "accepted" }
      : {
          code: run.error,
          ...(run.error === "outcome_unknown" ? { operationId: fixture.operationId } : {}),
        },
  );
  expect(execute.counts()).toEqual({ reads: run.reads, dispatches: run.calls ?? 0 });
});

test("registration captures the action, scope and connector before invocation", async () => {
  const scope = { ...fixture.scope };
  const resource: GuardResource = fixture.effect.resource;
  const operation = {
    action: fixture.action,
    resolve: () => ({ effect: fixture.effect, delivery: fixture.delivery }),
    requireAll: () => [{ permission: "export", resource }],
    execute: () => "registered",
  };
  const guard = createGuard(scope, operation, async (_actor, request, authorize, signal) => {
    expect(request.scope).toEqual(fixture.scope);
    expect(request.action).toBe(fixture.action);
    await authorize({
      identity: fixture.identity,
      signal,
      now: Date.now,
      check: async () => ({ allowed: true }),
    });
    return true;
  });
  scope.workspaceId = "another_workspace";
  operation.action = "weaker";
  operation.execute = () => "replacement";
  await expect(guard(caller, {})).resolves.toBe("registered");
  await expect(guard(caller, {}, { mode: "delegated" } as GuardRequest)).rejects.toMatchObject({
    code: "invalid_argument",
  });
});
