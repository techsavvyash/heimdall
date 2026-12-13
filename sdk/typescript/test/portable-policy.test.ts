import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { HeimdallError } from "../src/internal/errors.js";
import * as policy from "../src/policy.js";

type Run = {
  name: string;
  action: string;
  attributes?: Record<string, unknown>;
  actorLimit?: unknown;
  authorityLimit?: unknown;
  observedOffset?: number;
  creator?: boolean;
  noInitiator?: boolean;
  clockOffset?: number;
  checkError?: "deadline_exceeded";
  cancelled?: boolean;
  error?: string;
  allowed?: boolean;
  bindingDigest?: string;
};
const fixture = JSON.parse(
  readFileSync(
    new URL("../../../contracts/fixtures/portable-policy.json", import.meta.url),
    "utf8",
  ),
) as {
  source: string;
  declarations: policy.PolicyDeclarations;
  subjects: Required<Pick<policy.PolicyEvaluation, "actor" | "authority" | "initiator">>;
  scope: policy.PolicyScope;
  nowMillis: number;
  runs: Run[];
  invalidJSON: string[];
  invalidYAML: string[];
  digest: string;
};
const yaml = readFileSync(
  new URL("../../../contracts/fixtures/portable-policy.yaml", import.meta.url),
  "utf8",
);

const document: policy.PolicyDocument = {
  schemaVersion: 1,
  attributes: {
    "actor.limit": { type: "integer", source: "resolver", maxAge: "2000ms" },
    "authority.limit": { type: "integer", source: "resolver" },
    "actor.label": { type: "string", source: "perCall" },
    "initiator.approved": { type: "boolean", source: "perCall" },
    "resource.amount": { type: "integer", source: "perCall" },
    "workspace.span": { type: "duration", source: "perCall" },
  },
  permissions: {
    approve: policy.allOf(
      policy.workspace("expense.approve"),
      policy.role({ name: "reviewer", subject: "actor" }),
      policy.not(policy.relation("creator")),
      policy.lessThanOrEqual(policy.resource.integer("amount"), policy.actor.integer("limit")),
      policy.lessThanOrEqual(policy.resource.integer("amount"), policy.actor.integer("limit")),
      policy.greaterThan(policy.authority.integer("limit"), policy.actor.integer("limit")),
      policy.inSet(
        policy.actor.string("label"),
        policy.literal({ setOf: "string" }, ["\u2028", "editor", "é", "🙂", "é", "<", "é"]),
      ),
    ),
    bounds: policy.allOf(
      policy.greaterThanOrEqual(
        policy.resource.integer("amount"),
        policy.literal("integer", Number.MIN_SAFE_INTEGER),
      ),
      policy.lessThanOrEqual(
        policy.resource.integer("amount"),
        policy.literal("integer", Number.MAX_SAFE_INTEGER),
      ),
    ),
    expiry: policy.unexpired(
      policy.deadline(
        policy.literal("timestamp", "2026-12-12T00:00:00.000Z"),
        policy.literal("duration", "1s"),
      ),
    ),
    expiry_dynamic: policy.unexpired(
      policy.deadline(policy.now(), policy.workspaceAttributes.duration("span")),
    ),
    initiated: policy.equal(policy.initiator.boolean("approved"), policy.literal("boolean", true)),
    negation: policy.anyOf(
      policy.workspace("expense.approve"),
      policy.not(policy.equal(policy.resource.integer("amount"), policy.literal("integer", 0))),
    ),
    relation: policy.relation("creator"),
  },
};

const authored = {
  JSON: policy.parsePolicyJSON(fixture.source, fixture.declarations),
  YAML: policy.parsePolicyYAML(yaml, fixture.declarations),
  builder: policy.compilePolicy(document, fixture.declarations),
};

test("JSON, YAML and builder normalize into one reloadable immutable policy", () => {
  for (const model of Object.values(authored)) {
    expect(model.digest).toBe(fixture.digest);
    expect(model.canonicalJSON).toBe(authored.JSON.canonicalJSON);
    expect(model.hasAction("approve")).toBe(true);
    expect(model.hasAction("unknown")).toBe(false);
    expect(policy.parsePolicyJSON(model.canonicalJSON, fixture.declarations).digest).toBe(
      model.digest,
    );
  }
});

function evaluation(run: Run) {
  const controller = new AbortController();
  if (run.cancelled) controller.abort();
  const { actor, authority, initiator } = fixture.subjects;
  const now = fixture.nowMillis + (run.clockOffset ?? 0);
  let actorReads = 0;
  let authorityReads = 0;
  let portError: Error | undefined;
  const assertPort = (check: () => void) => {
    try {
      check();
    } catch (error) {
      portError = error as Error;
      throw error;
    }
  };
  const input: policy.PolicyEvaluation = {
    actor,
    authority,
    ...(run.noInitiator ? {} : { initiator }),
    scope: fixture.scope,
    signal: controller.signal,
    now: () => now,
    attributes: structuredClone(run.attributes ?? {}),
    resolvers: {
      "actor.limit": (lookup, signal) => {
        actorReads++;
        assertPort(() => {
          expect(lookup).toMatchObject({
            actor,
            authority,
            initiator,
            scope: fixture.scope,
            nowMillis: now,
            subjectKind: "actor",
            subject: actor,
          });
          expect(signal).toBe(controller.signal);
        });
        return {
          value: run.actorLimit,
          ...(run.observedOffset === undefined
            ? {}
            : { observedAtMillis: now + run.observedOffset }),
        };
      },
      "authority.limit": (lookup) => {
        authorityReads++;
        assertPort(() =>
          expect(lookup).toMatchObject({ subjectKind: "authority", subject: authority }),
        );
        return { value: run.authorityLimit };
      },
    },
    check: (request) => {
      if (run.checkError) throw new HeimdallError(run.checkError);
      assertPort(() => {
        const historical = request.kind === "relation" && run.action === "approve";
        const selector = historical || request.kind === "role" ? "actor" : "authority";
        expect(request).toMatchObject({
          historical,
          subjectKind: selector,
          subject: fixture.subjects[selector],
          scope: fixture.scope,
        });
      });
      return request.kind === "relation" ? run.creator === true : true;
    },
  };
  return {
    input,
    actorReads: () => actorReads,
    authorityReads: () => authorityReads,
    portError: () => portError,
  };
}

for (const [format, model] of Object.entries(authored)) {
  test.each(fixture.runs)(`${format} $name`, async (run) => {
    const setup = evaluation(run);
    const answer = await model.evaluateBound(run.action, setup.input).catch((error: unknown) => {
      if (error instanceof HeimdallError) return { code: error.code };
      throw error;
    });
    expect(answer).toMatchObject(
      run.error
        ? { code: run.error }
        : {
            allowed: run.allowed,
            ...(run.bindingDigest ? { bindingDigest: run.bindingDigest } : {}),
          },
    );
    const expectedReads = !run.error && run.action === "approve" ? [1, 1] : undefined;
    expect(expectedReads ? [setup.actorReads(), setup.authorityReads()] : undefined).toEqual(
      expectedReads,
    );
    expect(setup.portError()).toBeUndefined();
  });
}

test("binding changes with current facts while observation timestamps remain separate", async () => {
  const initial = fixture.runs[0]!;
  const variant = fixture.runs[2]!;
  const model = authored.builder;
  const first = await model.evaluateBound(initial.action, evaluation(initial).input);
  const refreshed = await model.evaluateBound(
    initial.action,
    evaluation({ ...initial, clockOffset: 1 }).input,
  );
  const changed = await model.evaluateBound(variant.action, evaluation(variant).input);
  expect(first.allowed && refreshed.allowed && changed.allowed).toBe(true);
  expect(first.bindingDigest).toBe(refreshed.bindingDigest);
  expect(first.bindingDigest).not.toBe(changed.bindingDigest);
});

test("trusted arguments are captured before an asynchronous lookup", async () => {
  const base = evaluation(fixture.runs[0]!).input;
  const data = { "actor.label": "editor", "resource.amount": 10000 };
  const result = authored.JSON.evaluate("approve", {
    ...base,
    attributes: data,
    async check(request, signal) {
      await Promise.resolve();
      data["resource.amount"] = 90000;
      return base.check!(request, signal);
    },
  });
  await expect(result).resolves.toBe(true);
});

test("cancellation during a port call blocks a negated result", async () => {
  const controller = new AbortController();
  const input = evaluation(fixture.runs[0]!).input;
  const { check } = input;
  const fixtureSignal = input.signal!;
  const result = authored.builder.evaluate("approve", {
    ...input,
    signal: controller.signal,
    async check(request, signal) {
      if (request.kind === "relation") {
        await Promise.resolve();
        controller.abort();
        return false;
      }
      if (signal !== controller.signal) throw new Error("port received a different signal");
      return check!(request, fixtureSignal);
    },
  });
  await expect(result).rejects.toMatchObject({ code: "cancelled" });
});

test.each(fixture.invalidJSON)("strict JSON rejects %s", (source) => {
  expect(() => policy.parsePolicyJSON(source, fixture.declarations)).toThrow("invalid_argument");
});

test.each(fixture.invalidYAML)("strict YAML rejects %s", (source) => {
  expect(() => policy.parsePolicyYAML(source, fixture.declarations)).toThrow("invalid_argument");
});

test("the native compiler rejects cyclic and explicitly mis-typed attribute builders", () => {
  const cycle: { not: policy.Expression } = { not: policy.relation("creator") };
  cycle.not = cycle;
  for (const expression of [
    cycle,
    policy.equal(policy.resource.duration("amount"), policy.literal("duration", "1ms")),
  ]) {
    expect(() =>
      policy.compilePolicy(
        { ...document, permissions: { relation: expression } },
        fixture.declarations,
      ),
    ).toThrow("invalid_argument");
  }
});
