import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import type { Pool } from "pg";
import { expect, it } from "vitest";
import type { ActorRef, AuthorityCheck } from "../src/internal/delegation/types.js";
import { HeimdallError } from "../src/internal/errors.js";
import { ClientRegistry } from "../src/internal/execution/client-policy.js";
import { createLiveAuthority } from "../src/internal/execution/live.js";
import { decodeIdentity, encodeIdentity } from "../src/internal/identity-encoding.js";

const scope = {
  productId: "ledger",
  environment: "test",
  issuer: "https://issuer.example",
  audience: "ledger-api",
};
const workspace = {
  productId: scope.productId,
  environment: scope.environment,
  workspaceId: "north",
};
const human: ActorRef = { kind: "human", issuer: scope.issuer, subject: "operator" };
const agent: ActorRef = {
  kind: "agent",
  issuer: scope.issuer,
  subject: "heimdall_agent_" + "a".repeat(32),
};
const signal = new AbortController().signal;
const registry = new ClientRegistry(
  [
    {
      clientId: "issuing",
      principals: ["human"],
      modes: ["independent"],
      permissions: [
        { permission: "read" },
        {
          permission: "read",
          resourceType: "document",
          delegateWith: "delegate_read",
          requestWith: "request_read",
          recipientWith: "receive_read",
        },
      ],
    },
    {
      clientId: "restricted",
      principals: ["agent"],
      modes: ["delegated", "instructed"],
      permissions: [{ permission: "read", resourceType: "document" }],
    },
    { clientId: "all", principals: ["human"], modes: ["independent"], allGranted: true },
  ],
  (permission, type) => type === undefined || (type === "document" && permission === "read"),
);
const fixture = JSON.parse(
  readFileSync(new URL("../../../contracts/fixtures/live-authority.json", import.meta.url), "utf8"),
) as {
  checks: {
    name: string;
    purpose: AuthorityCheck["purpose"];
    client: string;
    actor?: string;
    subject?: string;
    audience?: string;
    initiator?: "human" | "foreign" | "other";
    workspace?: string;
    environment?: string;
    target?: string;
    deny?: string;
    disableResource?: boolean;
    constrain?: boolean;
    allowed: boolean;
    managed?: boolean;
    managedDeny?: boolean;
    managedCalls?: number;
    graph: string[];
  }[];
};

type Options = Parameters<typeof createLiveAuthority>[0];
function setup(generations = [7, 7], deny?: string) {
  const graph: string[] = [];
  const scopes: unknown[][] = [];
  const get = (user: string, type: string, permission: string) => {
    const name =
      (decodeIdentity(user).subject === human.subject ? "operator" : "agent") +
      ":" +
      type +
      ":" +
      permission;
    graph.push(name);
    return name !== deny;
  };
  const pool = {
    connect: async () =>
      Object.assign(new EventEmitter(), {
        query: async (_sql: string, args: unknown[]) => {
          scopes.push(args.slice(7));
          const next = generations.shift();
          if (next === undefined) throw new Error("unexpected primary query");
          return {
            rows: [
              {
                ready: true,
                lifecycle: "active",
                mutation_blocked: false,
                generation: next === 0 ? null : String(next),
                active: next === 0 ? null : true,
                denied: false,
              },
            ],
          };
        },
        release: () => undefined,
      }),
  } as unknown as Pool;
  const options: Options = {
    scope,
    pool,
    registry,
    allows: (id) => id === workspace.workspaceId,
    active: (_actor, id) => id === workspace.workspaceId,
    resourceAccess: (ws, type, id) =>
      ws === workspace.workspaceId && type === "document" && id === "record",
    model: {
      checkMembership: async (user, ws) =>
        ws === workspace.workspaceId && get(user, "workspace", "member"),
      check: async (user, ws, permission) =>
        ws === workspace.workspaceId && get(user, "workspace", permission),
      checkResource: async (user, ws, type, id, permission) =>
        ws === workspace.workspaceId && id === "record" && get(user, type, permission),
    },
  };
  return { graph, scopes, options };
}

it.each(fixture.checks)("$name", async (vector) => {
  const { options, graph } = setup([], vector.deny);
  const initiator: ActorRef | undefined =
    vector.initiator === undefined
      ? undefined
      : {
          ...human,
          ...(vector.initiator === "foreign" ? { issuer: "https://foreign.example" } : {}),
          ...(vector.initiator === "other" ? { subject: "manager" } : {}),
        };
  const check = {
    purpose: vector.purpose,
    actor: vector.actor === "agent" ? agent : human,
    subject: vector.subject === "agent" ? agent : human,
    authority: vector.subject === "agent" || vector.purpose === "request" ? agent : human,
    ...(["delegate", "request"].includes(vector.purpose) ? { recipient: agent } : {}),
    ...(initiator === undefined ? {} : { initiator }),
    audience: vector.audience ?? scope.audience,
    clientId: vector.client,
    target: {
      permission: "read",
      ...(vector.target === undefined
        ? {}
        : {
            resourceType: "document",
            resourceId:
              vector.target === "inactive"
                ? "retired"
                : vector.target === "incarnation"
                  ? "incarnation-1"
                  : "record",
          }),
    },
  };
  if (vector.disableResource) delete options.resourceAccess;
  if (vector.constrain) options.constrain = () => false;
  const managed: { workspaceId: string; check: AuthorityCheck; signal: AbortSignal }[] = [];
  let legacyReads = 0;
  if (vector.managed) {
    options.resourceAccess = () => {
      legacyReads++;
      return true;
    };
    options.managedResource = async (workspaceId, check, callSignal) => {
      managed.push({ workspaceId, check, signal: callSignal });
      return !vector.managedDeny;
    };
  }
  const selected = {
    ...workspace,
    workspaceId: vector.workspace ?? workspace.workspaceId,
    environment: vector.environment ?? workspace.environment,
  };
  const authority = createLiveAuthority(options);
  await expect(authority.check(selected, check, signal)).resolves.toBe(vector.allowed);
  expect(graph).toEqual(vector.graph);
  expect(managed).toEqual(
    Array.from({ length: vector.managedCalls ?? 0 }, () => ({
      workspaceId: "north",
      check,
      signal,
    })),
  );
  expect(legacyReads).toBe(0);
});

it("binds verified graph membership to the same live primary generation", async () => {
  const { options, graph, scopes } = setup();
  const authority = createLiveAuthority(options);
  await expect(authority.eligibility(workspace, agent, signal)).resolves.toBe(7);
  expect(graph).toEqual(["agent:workspace:member"]);
  const hash = createHash("sha256").update(encodeIdentity(agent.issuer, agent.subject)).digest();
  expect(scopes).toEqual(Array.from({ length: 2 }, () => ["ledger", "test", "north", hash]));
});

it("rejects a lifetime change, missing generation, and missing graph membership", async () => {
  await expect(
    createLiveAuthority(setup([1, 2]).options).eligibility(workspace, human, signal),
  ).resolves.toBe(0);
  await expect(
    createLiveAuthority(setup([0]).options).eligibility(workspace, human, signal),
  ).resolves.toBe(0);
  const { options } = setup([5], "operator:workspace:member");
  await expect(createLiveAuthority(options).eligibility(workspace, human, signal)).resolves.toBe(0);
});

it("rejects a foreign issuer or deployment and reserved-subject kind swapping before any reads", async () => {
  const { options, graph, scopes } = setup([]);
  const authority = createLiveAuthority(options);
  await expect(
    authority.eligibility(workspace, { ...human, issuer: "https://foreign.example" }, signal),
  ).resolves.toBe(0);
  await expect(authority.eligibility(workspace, { ...agent, kind: "human" }, signal)).resolves.toBe(
    0,
  );
  await expect(
    authority.eligibility({ ...workspace, environment: "other" }, human, signal),
  ).resolves.toBe(0);
  expect(graph).toEqual([]);
  expect(scopes).toEqual([]);
});

it("preserves typed dependency failures and cancellation without allowing malformed results", async () => {
  const malformed = setup([1]).options;
  malformed.active = () => undefined as unknown as boolean;
  await expect(
    createLiveAuthority(malformed).eligibility(workspace, human, signal),
  ).rejects.toThrow("unavailable");
  const failed = setup([1]).options;
  failed.active = () => {
    throw new HeimdallError("deadline_exceeded");
  };
  await expect(createLiveAuthority(failed).eligibility(workspace, human, signal)).rejects.toThrow(
    "deadline_exceeded",
  );
  const controller = new AbortController();
  const cancelled = setup([1]).options;
  cancelled.active = () => {
    controller.abort();
    return true;
  };
  await expect(
    createLiveAuthority(cancelled).eligibility(workspace, human, controller.signal),
  ).rejects.toThrow("cancelled");
});
