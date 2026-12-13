import assert from "node:assert/strict";
import { expect, test } from "vitest";
import type { AuthorityCheck, Scope } from "../src/internal/delegation/types.js";
import type { IdentityOptions } from "../src/internal/identity-runtime/types.js";
import type { AgentOptions } from "../src/internal/execution/administration.js";
import { captureAuthority, type AuthorityOptions } from "../src/internal/execution/authority.js";
import type { ClientPolicy } from "../src/internal/execution/client-policy.js";
import type { Person } from "../src/internal/execution/proof.js";
import type { HumanWorkload, TaskAssignment } from "../src/internal/execution/types.js";

const actor: Person = { kind: "human", issuer: "https://issuer.example", subject: "maya" };
const scope: Scope = { productId: "ledger", environment: "test", workspaceId: "north" };
const assignment: TaskAssignment = {
  actor,
  clientId: "web",
  audience: "api",
  workspaceId: scope.workspaceId,
  workloadId: "workload",
  executionId: "execution",
  mode: "independent",
  expiresAt: 1000,
};
const check: AuthorityCheck = {
  purpose: "exercise",
  actor,
  subject: actor,
  authority: actor,
  audience: "api",
  clientId: "web",
  target: { permission: "read" },
};
const identity = { clients: [{ clientId: "web" }] } as unknown as IdentityOptions;
const known = (permission: string) => permission === "read";
const signal = new AbortController().signal;

class Workload {
  #workloadId = "worker";

  async verifyRegistration() {
    return { clientId: "tool", audience: "api", workloadId: this.#workloadId };
  }

  async verify() {
    return {
      clientId: "tool",
      audience: "api",
      workloadId: this.#workloadId,
      executionId: "run",
      workspaceId: "north",
      credentialId: "credential",
      mode: "independent" as const,
      expiresAt: 1000,
      senderBinding: "fixture-sender",
    };
  }
}

class Spiffe {
  #sender = "fixture-sender";
  trustDomain = "workload.example";

  async verify() {
    return { spiffeId: "spiffe://workload.example/task", senderBinding: this.#sender };
  }
}

class Agents implements AgentOptions {
  #managementCredential = "fixture-management";
  #organization = "fixture-organization";
  workload = new Workload();
  spiffe = new Spiffe();
  requireKeyExpiry = true;

  get organizationId() {
    return this.#organization;
  }

  set organizationId(value: string) {
    this.#organization = value;
  }

  async managementCredential() {
    return this.#managementCredential;
  }

  async authorize() {
    return this.#managementCredential === "fixture-management";
  }
}

class Declaration implements AuthorityOptions {
  #workloadId = "fixture-human";
  #session = "fixture-session";
  #permission = "read";
  clients: ClientPolicy[] = [
    {
      clientId: "web",
      principals: ["human"],
      modes: ["independent", "delegated"],
      permissions: [{ permission: "read" }],
    },
    { clientId: "tool", principals: ["agent"], modes: ["independent"], allGranted: true },
  ];
  delegation = { maxDepth: 2, maxLifetimeMs: 60_000 };
  agents = new Agents();

  async resolveTask() {
    return { targets: [{ permission: this.#permission }], expiresAt: 1000 };
  }

  async verifyHumanWorkload(): Promise<HumanWorkload> {
    return { ...assignment, workloadId: this.#workloadId, senderBinding: "fixture-sender" };
  }

  async participantSession() {
    return { clientId: "web", handle: this.#session };
  }

  async constrain() {
    return this.#permission === "read";
  }
}

test("keeps class receivers and captured methods when the declaration changes", async () => {
  const input = new Declaration();
  const captured = captureAuthority(input, identity, known);
  const original = captured.options;
  const originalAgent = original.agents;
  assert.ok(
    originalAgent?.spiffe &&
      original.verifyHumanWorkload &&
      original.participantSession &&
      original.constrain,
  );

  input.clients.splice(0);
  input.delegation.maxDepth = 8;
  input.agents.organizationId = "changed";
  input.agents.requireKeyExpiry = false;
  input.agents.spiffe.trustDomain = "changed.example";
  input.resolveTask = async () => {
    throw new Error("changed task resolver");
  };
  input.verifyHumanWorkload = async () => {
    throw new Error("changed human proof");
  };
  input.participantSession = async () => {
    throw new Error("changed participant session");
  };
  input.constrain = async () => false;
  input.agents.managementCredential = async () => {
    throw new Error("changed credential");
  };
  input.agents.authorize = async () => false;
  input.agents.workload.verifyRegistration = async () => {
    throw new Error("changed workload registration");
  };
  input.agents.workload.verify = async () => {
    throw new Error("changed workload verification");
  };
  input.agents.spiffe.verify = async () => {
    throw new Error("changed SPIFFE verification");
  };

  expect(captured.registry.accepts("web", "human", "delegated")).toBe(true);
  expect(captured.agentClients).toEqual(["tool"]);
  expect(original.delegation).toEqual({ maxDepth: 2, maxLifetimeMs: 60_000 });
  expect(originalAgent.organizationId).toBe("fixture-organization");
  expect(originalAgent.requireKeyExpiry).toBe(true);
  expect(originalAgent.spiffe.trustDomain).toBe("workload.example");
  await expect(original.resolveTask(assignment, signal)).resolves.toEqual({
    targets: [{ permission: "read" }],
    expiresAt: 1000,
  });
  await expect(original.verifyHumanWorkload({}, signal)).resolves.toMatchObject({
    workloadId: "fixture-human",
  });
  await expect(original.participantSession(actor, "north", signal)).resolves.toEqual({
    clientId: "web",
    handle: "fixture-session",
  });
  await expect(original.constrain(scope, check, signal)).resolves.toBe(true);
  await expect(originalAgent.managementCredential(signal)).resolves.toBe("fixture-management");
  await expect(
    originalAgent.authorize(actor, "agents.register", { operationId: "test" }, signal),
  ).resolves.toBe(true);
  await expect(originalAgent.workload.verifyRegistration({}, signal)).resolves.toMatchObject({
    workloadId: "worker",
  });
  await expect(originalAgent.workload.verify({}, signal)).resolves.toMatchObject({
    workloadId: "worker",
  });
  await expect(originalAgent.spiffe.verify({}, signal)).resolves.toMatchObject({
    spiffeId: "spiffe://workload.example/task",
  });
});

test.each(["resolveTask", "verifyHumanWorkload", "participantSession", "constrain"])(
  "rejects a noncallable %s",
  (method) => {
    const input = Object.assign(new Declaration(), { [method]: false });
    expect(() => captureAuthority(input, identity, known)).toThrow("invalid_argument");
  },
);

test.each([
  ["managementCredential", (a: Agents) => a],
  ["authorize", (a: Agents) => a],
  ["verifyRegistration", (a: Agents) => a.workload],
  ["verify", (a: Agents) => a.workload],
  ["verify", (a: Agents) => a.spiffe],
] as const)("rejects noncallable agent port %s", (method, receiver) => {
  const input = new Declaration();
  Object.assign(receiver(input.agents), { [method]: null });
  expect(() => captureAuthority(input, identity, known)).toThrow("invalid_argument");
});
