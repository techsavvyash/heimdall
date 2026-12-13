import { expect, test } from "vitest";
import type { GuardEvidence, GuardIdentity } from "../src/guard.js";
import {
  createOutboundAuthorization,
  type OutboundRuntimePorts,
} from "../src/internal/outbound-runtime.js";
import type { DecisionActor } from "../src/runtime.js";

const actor = Object.freeze({}) as DecisionActor;
const request = {
  scope: { productId: "ledger", environment: "test", workspaceId: "west" },
  action: "report.send",
  operationId: "operation_1",
};
const principal = { kind: "human", issuer: "https://id.example", subject: "mira" } as const;
const identity: GuardIdentity = { actor: principal, authority: principal, mode: "independent" };
const effect: GuardEvidence = {
  ...request,
  effect: {
    connectionId: "connection_id",
    connectionGeneration: 1,
    accountId: "account",
    destinationId: "channel",
    contentDigest: "a".repeat(64),
    resource: { type: "report", id: "report_7", incarnation: "report_inc_3" },
  },
  effectDigest: "b".repeat(64),
  decisionDigest: "c".repeat(64),
  identity,
};

test.each([true, false])(
  "outbound audit binds required checks and exact effect %s",
  async (release) => {
    const events: string[] = [];
    const signal = new AbortController().signal;
    let actionChecks = 0;
    const ports: OutboundRuntimePorts = {
      now: () => 3000,
      async audit(subject, bound, decide, received) {
        expect(subject).toBe(actor);
        expect(received).toBe(signal);
        expect(bound).toBe(request);
        events.push("outer requested");
        const allowed = await decide(received, "parent_1");
        events.push("outer completed");
        return allowed;
      },
      async workspace(subject, bound, permission, parent, received) {
        expect(subject).toBe(actor);
        expect(bound).toBe(request);
        expect(parent).toBe("parent_1");
        expect(received).toBe(signal);
        events.push(permission);
        if (permission === request.action) actionChecks++;
        return actionChecks < 2 || release;
      },
      async resource(subject, bound, check, parent, received) {
        expect(subject).toBe(actor);
        expect(bound).toBe(request);
        expect(parent).toBe("parent_1");
        expect(received).toBe(signal);
        expect(check.resource).toEqual(effect.effect.resource);
        expect(check.attributes).toEqual({ "actor.flag": true });
        events.push("export");
        return { allowed: true, bindingDigest: "e".repeat(64) };
      },
      async identity(subject, bound, received) {
        expect(subject).toBe(actor);
        expect(bound).toBe(request);
        expect(received).toBe(signal);
        events.push("identity");
        return { identity, authenticatedAt: 2500 };
      },
      async effect(subject, evidence, parent, received) {
        expect(subject).toBe(actor);
        expect(evidence).toBe(effect);
        expect(parent).toBe("parent_1");
        expect(received).toBe(signal);
        events.push("effect committed");
        return true;
      },
    };
    await expect(
      createOutboundAuthorization(ports)(
        actor,
        request,
        async (auth) => {
          expect(auth.identity).toBe(identity);
          expect(auth.authenticatedAt).toBe(2500);
          expect(auth.now()).toBe(3000);
          await expect(auth.check({ permission: "workspace.read" }, signal)).resolves.toEqual({
            allowed: true,
          });
          await expect(
            auth.check(
              {
                permission: "export",
                resource: effect.effect.resource,
                attributes: { "actor.flag": true },
              },
              signal,
            ),
          ).resolves.toEqual({ allowed: true, bindingDigest: "e".repeat(64) });
          return effect;
        },
        signal,
      ),
    ).resolves.toBe(release);
    expect(events).toEqual([
      "outer requested",
      "report.send",
      "identity",
      "workspace.read",
      "export",
      "report.send",
      ...(release ? ["effect committed"] : []),
      "outer completed",
    ]);
  },
);
