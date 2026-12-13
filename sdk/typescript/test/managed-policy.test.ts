import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Pool } from "pg";
import { expect, test } from "vitest";
import {
  createManagedPolicyEvaluator,
  captureManagedPolicies,
} from "../src/internal/managed-policy.js";
import { HeimdallError } from "../src/internal/errors.js";
import { encodeIdentity } from "../src/internal/identity-encoding.js";
import { compileTenantModel } from "../src/internal/tenant-model.js";
import { parsePolicyJSON, type AttributeResolver, type PolicySubject } from "../src/policy.js";

type Subject = "actor" | "authority" | "initiator";
type Run = {
  name: string;
  action: string;
  typed?: boolean;
  workspace?: string[];
  authorityEditor?: boolean;
  relationError?: boolean;
  actorCreator?: boolean;
  actorEditor?: boolean;
  oldActorEditor?: boolean;
  noCreatorConfig?: boolean;
  clockOffset?: number;
  amount?: number;
  limit?: number;
  resolverError?: boolean;
  mutateAttrs?: boolean;
  missingGeneration?: Subject;
  missingGraph?: Subject;
  noInitiator?: boolean;
  generationChanges?: boolean;
  generationOffset?: number;
  inactive?: boolean;
  blocked?: boolean;
  target?: "incarnation" | "wrong";
  changedIncarnation?: boolean;
  missingResource?: boolean;
  changedAfterConsult?: boolean;
  consults?: number;
  resolves?: number;
  cancelled?: boolean;
  allow?: boolean;
  error?: string;
  bindingDigest?: string;
};

const fixture = JSON.parse(
  readFileSync(new URL("../../../contracts/fixtures/managed-policy.json", import.meta.url), "utf8"),
) as {
  manifest: Parameters<typeof captureManagedPolicies>[0];
  overrideSource: string;
  scope: { productId: string; environment: string; issuer: string };
  workspaceId: string;
  kind: string;
  id: string;
  incarnation: string;
  subjects: Record<Subject, PolicySubject>;
  nowMillis: number;
  defaultDigest: string;
  typedDigest: string;
  defaultCombined: string;
  typedCombined: string;
  runs: Run[];
};
const fallback = captureManagedPolicies(fixture.manifest);
const typed = parsePolicyJSON(fixture.overrideSource, {
  actions: ["read", "edit", "review"],
  workspacePermissions: fixture.manifest.permissions,
  roles: Object.keys(fixture.manifest.roles),
  relations: ["creator", "editor"],
});

function setUp(run: Run) {
  const signal = run.cancelled ? AbortSignal.abort() : new AbortController().signal;
  const user = Object.fromEntries(
    Object.entries(fixture.subjects).map(([kind, subject]) => [
      kind,
      encodeIdentity(fixture.scope.issuer, subject.id),
    ]),
  ) as Record<Subject, string>;
  const hashed = new Map(
    Object.entries(user).map(([kind, value]) => [
      createHash("sha256").update(value).digest("hex"),
      kind as Subject,
    ]),
  );
  const defaultGen = { actor: 4, authority: 9, initiator: 12 };
  const reads = { actor: 0, authority: 0, initiator: 0 };
  const number = (subject: Subject) => defaultGen[subject] + (run.generationOffset ?? 0);
  const pool = {
    async connect() {
      return {
        on: () => undefined,
        removeListener: () => undefined,
        release: () => undefined,
        async query(text: string, values: unknown[]) {
          expect(text).toContain("heimdall_managed.membership_generations");
          expect(values.slice(7, 10)).toEqual([
            fixture.scope.productId,
            fixture.scope.environment,
            fixture.workspaceId,
          ]);
          const subject = hashed.get((values[10] as Buffer).toString("hex"))!;
          reads[subject]++;
          const missing = subject === run.missingGeneration;
          const generation =
            number(subject) +
            (run.generationChanges && subject === "actor" && reads.actor > 1 ? 1 : 0);
          return {
            rows: [
              {
                ready: true,
                lifecycle: "active",
                mutation_blocked: false,
                denied: false,
                generation: missing ? null : String(generation),
                active: missing ? null : true,
              },
            ],
          };
        },
      };
    },
  } as unknown as Pool;
  let consults = 0;
  let resolves = 0;
  let resolverCalls = 0;
  const ref = { workspaceId: fixture.workspaceId, type: fixture.kind, id: fixture.id };
  const attrs = { "resource.amount": run.amount ?? 5000, "resource.labels": ["ready"] };
  const nowMillis = fixture.nowMillis + (run.clockOffset ?? 0);
  const lookupLimit: AttributeResolver = (lookup) => {
    resolverCalls++;
    expect(lookup.subject).toEqual(fixture.subjects.actor);
    expect(lookup.nowMillis).toBe(nowMillis);
    expect(lookup.scope).toMatchObject({
      workspaceId: fixture.workspaceId,
      resourceId: fixture.id,
      resourceIncarnation: fixture.incarnation,
    });
    if (run.resolverError) throw new HeimdallError("unavailable");
    return { value: run.limit ?? 10000 };
  };
  const selected = run.typed
    ? captureManagedPolicies(fixture.manifest, {
        document: { policy: typed, resolvers: { "actor.limit": lookupLimit } },
      })
    : fallback;
  expect(selected.combinedDigest).toBe(run.typed ? fixture.typedCombined : fixture.defaultCombined);
  const evaluator = createManagedPolicyEvaluator(selected, {
    scope: fixture.scope,
    pool,
    async allows(workspaceId) {
      expect(workspaceId).toBe(fixture.workspaceId);
      if (run.mutateAttrs) {
        attrs["resource.amount"] = 90000;
        attrs["resource.labels"][0] = "discarded";
      }
      if (run.blocked) throw new HeimdallError("unavailable");
      return !run.inactive;
    },
    model: {
      async check(subject, workspaceId, permission) {
        expect(workspaceId).toBe(fixture.workspaceId);
        expect(subject).toBe(user.authority);
        return run.workspace?.includes(permission) ?? false;
      },
      async checkMembership(subject, workspaceId) {
        expect(workspaceId).toBe(fixture.workspaceId);
        return run.missingGraph === undefined || subject !== user[run.missingGraph];
      },
      async checkRole(subject, workspaceId, role) {
        expect(workspaceId).toBe(fixture.workspaceId);
        expect(subject).toBe(user.actor);
        return role === "reviewer";
      },
    },
    resources: {
      async resolve(workspaceId, kind, incarnation) {
        resolves++;
        expect([workspaceId, kind, incarnation]).toEqual([
          fixture.workspaceId,
          fixture.kind,
          fixture.incarnation,
        ]);
        return run.missingResource ? null : ref;
      },
      async evaluate(resolved, evaluate, operation) {
        consults++;
        expect(resolved).toEqual(ref);
        expect(operation).toBe(signal);
        const allowed = await evaluate({
          resource: { ...ref, incarnation: run.changedIncarnation ? "inc_3" : fixture.incarnation },
          nowMillis,
          ...(run.noCreatorConfig ? {} : { creatorRelation: "creator" }),
          async relation(name, subject, generation, historical) {
            const selector = run.typed ? "actor" : "authority";
            expect(subject).toBe(user[selector]);
            expect(generation).toBe(number(selector));
            expect(historical).toBe(
              run.typed === true && name === "creator" && !run.noCreatorConfig,
            );
            if (run.relationError) throw new HeimdallError("deadline_exceeded");
            if (historical) return run.actorCreator === true;
            if (name !== "editor") return false;
            if (subject === user.authority) return run.authorityEditor === true;
            return (
              run.actorEditor === true ||
              (run.oldActorEditor === true && generation === defaultGen.actor - 1)
            );
          },
        });
        return allowed && !run.changedAfterConsult;
      },
    },
  });
  const { actor, authority, initiator } = fixture.subjects;
  const target =
    run.target === "incarnation"
      ? { incarnation: fixture.incarnation }
      : run.target === "wrong"
        ? { id: fixture.id, incarnation: "stale_inc" }
        : { id: fixture.id };
  return {
    evaluate: () =>
      evaluator.evaluate(
        fixture.workspaceId,
        fixture.kind,
        target,
        run.action,
        { actor, authority, ...(run.noInitiator ? {} : { initiator }) },
        run.typed ? attrs : undefined,
        signal,
      ),
    counts: () => ({ consults, resolves }),
    reads: () => ({ ...reads }),
    resolverCalls: () => resolverCalls,
  };
}

test.each(fixture.runs)("managed policy $name", async (run) => {
  const setup = setUp(run);
  const answer = await setup.evaluate().catch((error: unknown) => {
    if (error instanceof HeimdallError) return { code: error.code };
    throw error;
  });
  const digestPattern = expect.stringMatching(/^[a-f0-9]{64}$/) as unknown;
  expect(answer).toMatchObject(
    run.error
      ? { code: run.error }
      : {
          allowed: run.allow ?? false,
          policyDigest: run.typed ? fixture.typedDigest : fixture.defaultDigest,
          ...(!run.allow
            ? {}
            : {
                incarnation: fixture.incarnation,
                bindingDigest: run.bindingDigest ?? digestPattern,
              }),
        },
  );
  expect(setup.counts()).toEqual({ consults: run.consults ?? 1, resolves: run.resolves ?? 0 });
  const expectedReads =
    !run.error && run.allow
      ? {
          actor: 2,
          authority: 2,
          initiator: run.noInitiator ? 0 : 2,
        }
      : undefined;
  expect(expectedReads ? setup.reads() : undefined).toEqual(expectedReads);
  const resolverCalls = run.allow && run.typed ? 1 : undefined;
  expect(resolverCalls ? setup.resolverCalls() : undefined).toBe(resolverCalls);
});

test("legacy order and maximum v1 matrix sizes remain supported", () => {
  const reordered = structuredClone(fixture.manifest);
  const edit = reordered.resources!.document!.permissions.edit!;
  edit.reverse().forEach((terms) => terms.reverse());
  expect(captureManagedPolicies(reordered).combinedDigest).toBe(fixture.defaultCombined);

  const permissions = Array.from({ length: 128 }, (_, i) => `doc.p${i}${"x".repeat(116)}`);
  const groups = Array.from({ length: 16 }, (_, i) =>
    permissions.slice(i * 8, i * 8 + 8).map((p) => `workspace:${p}`),
  );
  const large = {
    ...fixture.manifest,
    permissions,
    roles: { owner: permissions },
    resources: {
      document: {
        relations: {},
        permissions: Object.fromEntries(
          Array.from({ length: 32 }, (_, i) => [`action_${i}`, groups]),
        ),
      },
    },
  };
  const pinned = compileTenantModel(large, {
    productId: large.productId,
    manifestVersion: large.version,
    clientKey: "web",
  });
  expect(pinned.resources?.document?.permissions.action_31).toBeDefined();
  expect(captureManagedPolicies(large).digest("document", "action_31")).toMatch(/^[a-f0-9]{64}$/);
});

test("managed binding includes current membership generations", async () => {
  const allow = fixture.runs[0]!;
  const fresh = await setUp(allow).evaluate();
  const rejoined = await setUp({ ...allow, generationOffset: 1 }).evaluate();
  expect(fresh.allowed && rejoined.allowed).toBe(true);
  expect(fresh.bindingDigest).not.toBe(rejoined.bindingDigest);
});
