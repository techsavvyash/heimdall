import {
  actor,
  allOf,
  anyOf,
  authority,
  compilePolicy,
  deadline,
  equal,
  greaterThan,
  greaterThanOrEqual,
  HeimdallError,
  initiator,
  inSet,
  lessThanOrEqual,
  literal,
  not,
  now,
  parsePolicyJSON,
  parsePolicyYAML,
  relation,
  resource,
  role,
  unexpired,
  workspace,
  workspaceAttributes,
} from "@techsavvyash/heimdall-sdk";

const amount = resource.integer("amount");
const actorLimit = actor.integer("limit");
const productPermission = workspace("expense.approve");
const instant = "2026-12-12T00:00:00.000Z";

function builder(timestamp = instant) {
  return {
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
      approve: allOf(
        productPermission,
        role({ name: "reviewer", subject: "actor" }),
        not(relation("creator")),
        lessThanOrEqual(amount, actorLimit),
        lessThanOrEqual(amount, actorLimit),
        greaterThan(authority.integer("limit"), actorLimit),
        inSet(
          actor.string("label"),
          literal({ setOf: "string" }, ["\u2028", "editor", "é", "🙂", "é", "<", "é"]),
        ),
      ),
      bounds: allOf(
        greaterThanOrEqual(amount, literal("integer", Number.MIN_SAFE_INTEGER)),
        lessThanOrEqual(amount, literal("integer", Number.MAX_SAFE_INTEGER)),
      ),
      expiry: unexpired(deadline(literal("timestamp", timestamp), literal("duration", "1s"))),
      expiry_dynamic: unexpired(deadline(now(), workspaceAttributes.duration("span"))),
      initiated: equal(initiator.boolean("approved"), literal("boolean", true)),
      negation: anyOf(productPermission, not(equal(amount, literal("integer", 0)))),
      relation: relation("creator"),
    },
  };
}

async function evaluate(model, { subjects, scope, nowMillis }, sample) {
  const clock = nowMillis + (sample.clockOffset ?? 0);
  const checks = [];
  const lookups = [];
  const resolvers = {
    "actor.limit": (lookup) => {
      lookups.push([lookup.subjectKind, lookup.subject.id]);
      return {
        value: sample.actorLimit,
        ...(sample.observedOffset === undefined
          ? {}
          : { observedAtMillis: clock + sample.observedOffset }),
      };
    },
    "authority.limit": (lookup) => {
      lookups.push([lookup.subjectKind, lookup.subject.id]);
      return { value: sample.authorityLimit };
    },
  };
  let decision;
  try {
    decision = await model.evaluateBound(sample.action, {
      ...subjects,
      ...(sample.noInitiator ? { initiator: undefined } : {}),
      scope,
      now: () => clock,
      attributes: sample.attributes ?? {},
      resolvers,
      check(request) {
        checks.push([request.kind, request.subjectKind, request.subject.id, request.historical]);
        if (sample.checkError) throw new HeimdallError(sample.checkError);
        return request.kind !== "relation" || sample.creator === true;
      },
      signal: sample.cancelled ? AbortSignal.abort() : new AbortController().signal,
    });
  } catch (error) {
    if (!(error instanceof HeimdallError)) throw error;
    decision = { error: error.code };
  }
  return { name: sample.name, clock, ...decision, checks, lookups };
}

export async function policyContract({ key, input }) {
  const { profile, source, declarations } = input;
  const compile = (source, timestamp = instant) => {
    switch (profile) {
      case "ts-builder":
        return compilePolicy(builder(timestamp), declarations);
      case "yaml":
        return parsePolicyYAML(source, declarations);
      case "json":
      case "go-builder":
        return parsePolicyJSON(source, declarations);
      default:
        throw new HeimdallError("invalid_argument");
    }
  };
  const model = compile(source);
  const { canonicalJSON, digest } = model;
  if (!input.runs) return { operationId: key, canonicalJSON, digest };
  const samples = await Promise.all(input.runs.map((sample) => evaluate(model, input, sample)));
  const at = (timestamp) =>
    compile(source?.replace(/2026-12-12T00:00:00(?:\.\d+)?Z/u, timestamp), timestamp);
  const timestamps = ["2026-12-12T00:00:00Z", "2026-12-12T00:00:00.0Z", instant].map(
    (timestamp) => at(timestamp).digest,
  );
  let timestampError;
  try {
    at("2026-12-12T00:00:00.0000Z");
  } catch (error) {
    if (!(error instanceof HeimdallError)) throw error;
    timestampError = error.code;
  }
  return { operationId: key, canonicalJSON, digest, samples, timestamps, timestampError };
}
