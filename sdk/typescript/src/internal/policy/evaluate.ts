import { createHash } from "node:crypto";
import { checkCancellation, HeimdallError, redactError } from "../errors.js";
import {
  addDeadline,
  compare,
  type Attribute,
  type Predicate,
  type Rule,
  type SubjectKind,
  type TypedOperand,
} from "./model.js";
import { canonical, fields, invalid, normalize, record, safeInteger, type Value } from "./value.js";

export interface PolicyScope {
  readonly productId: string;
  readonly environment: string;
  readonly workspaceId: string;
  readonly resourceType?: string;
  readonly resourceId?: string;
  readonly resourceIncarnation?: string;
}
export interface PolicySubject {
  readonly kind: "human" | "agent";
  readonly id: string;
}
type Subjects = {
  readonly actor: PolicySubject;
  readonly authority: PolicySubject;
  readonly initiator?: PolicySubject;
};
export type PolicyCheck = Readonly<Predicate> & {
  readonly subject: PolicySubject;
  readonly scope: PolicyScope;
};
export type PolicyLookup = Subjects & {
  readonly path: string;
  readonly scope: PolicyScope;
  readonly subjectKind?: SubjectKind;
  readonly subject?: PolicySubject;
  readonly nowMillis: number;
};
export interface AttributeObservation {
  readonly value: unknown;
  readonly observedAtMillis?: number;
}
export type AttributeResolver = (
  input: PolicyLookup,
  signal: AbortSignal,
) => AttributeObservation | Promise<AttributeObservation>;
export interface PolicyEvaluation extends Subjects {
  readonly scope: PolicyScope;
  readonly attributes?: Readonly<Record<string, unknown>>;
  readonly resolvers?: Readonly<Record<string, AttributeResolver>>;
  readonly check?: (input: PolicyCheck, signal: AbortSignal) => boolean | Promise<boolean>;
  readonly now?: () => number;
  readonly signal?: AbortSignal;
}
export interface PolicyDecision {
  readonly allowed: boolean;
  readonly bindingDigest: string;
}

export function digest(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

function forbidden(): never {
  throw new HeimdallError("forbidden");
}

function unavailable(): never {
  throw new HeimdallError("unavailable");
}

function id(value: unknown): value is string {
  return (
    typeof value === "string" && value.length > 0 && value.isWellFormed() && !value.includes("\0")
  );
}

function scopeOf(raw: PolicyScope): PolicyScope {
  const { productId, environment, workspaceId, resourceType, resourceId, resourceIncarnation } =
    raw;
  if (
    !id(productId) ||
    !id(environment) ||
    !id(workspaceId) ||
    ((resourceType !== undefined || resourceId !== undefined) &&
      (!id(resourceType) || !id(resourceId))) ||
    (resourceIncarnation !== undefined && (!id(resourceIncarnation) || resourceId === undefined))
  )
    return invalid();
  return Object.freeze({
    productId,
    environment,
    workspaceId,
    ...(resourceType === undefined ? {} : { resourceType }),
    ...(resourceId === undefined ? {} : { resourceId }),
    ...(resourceIncarnation === undefined ? {} : { resourceIncarnation }),
  });
}

function subjectOf(raw: PolicySubject): PolicySubject {
  const { kind, id: value } = raw ?? {};
  if ((kind !== "human" && kind !== "agent") || !id(value)) return forbidden();
  return Object.freeze({ kind, id: value });
}

function lookupSubject(path: string): SubjectKind | undefined {
  const prefix = path.slice(0, path.indexOf("."));
  if (prefix === "actor" || prefix === "authority" || prefix === "initiator") return prefix;
  return undefined;
}

function selectSubject(subjects: Subjects, selector: SubjectKind): PolicySubject {
  return subjects[selector] ?? forbidden();
}

async function dependency<T>(signal: AbortSignal, callback: () => T | Promise<T>): Promise<T> {
  checkCancellation(signal);
  try {
    const result = await callback();
    checkCancellation(signal);
    return result;
  } catch (error) {
    checkCancellation(signal);
    if (error instanceof HeimdallError) throw redactError(error);
    if (error instanceof DOMException && error.name === "AbortError")
      throw new HeimdallError("cancelled");
    if (error instanceof DOMException && error.name === "TimeoutError")
      throw new HeimdallError("deadline_exceeded");
    return unavailable();
  }
}

export async function evaluateRule(
  policyDigest: string,
  action: string,
  rule: Rule,
  declarations: ReadonlyMap<string, Attribute>,
  input: PolicyEvaluation,
  bind: boolean,
): Promise<boolean | PolicyDecision> {
  const signal = input.signal ?? new AbortController().signal;
  checkCancellation(signal);
  const scope = scopeOf(input.scope);
  const identity = Object.freeze({
    actor: subjectOf(input.actor),
    authority: subjectOf(input.authority),
    ...(input.initiator === undefined ? {} : { initiator: subjectOf(input.initiator) }),
  });
  const explicit = new Map<string, Value>();
  for (const [path, value] of Object.entries(record(input.attributes ?? {}))) {
    const declaration = declarations.get(path);
    if (declaration?.source !== "perCall") return invalid();
    explicit.set(path, normalize(declaration.type, value));
  }
  const resolvers = new Map(Object.entries(record(input.resolvers ?? {})));
  const check = input.check;
  const now = input.now ?? Date.now;
  let nowMillis: number;
  try {
    nowMillis = safeInteger(now());
  } catch {
    return unavailable();
  }
  const resolved = new Map<string, Value>();
  const checks = new Map<string, boolean>();

  async function fact(path: string, type: Attribute): Promise<Value> {
    if (resolved.has(path)) return resolved.get(path)!;
    const subjectKind = lookupSubject(path);
    const subject = subjectKind ? selectSubject(identity, subjectKind) : undefined;
    if (path.startsWith("resource.") && scope.resourceId === undefined) return forbidden();
    let value: Value;
    if (type.source === "perCall") {
      if (!explicit.has(path)) return forbidden();
      value = explicit.get(path)!;
    } else {
      const resolver = resolvers.get(path);
      if (typeof resolver !== "function") return unavailable();
      const observation = await dependency(signal, () =>
        (resolver as AttributeResolver)(
          Object.freeze({
            ...identity,
            path,
            scope,
            nowMillis,
            ...(subjectKind ? { subjectKind, subject: subject! } : {}),
          }),
          signal,
        ),
      );
      try {
        const data = fields(observation, ["value"], ["observedAtMillis"]);
        if (Object.hasOwn(data, "observedAtMillis") || type.maxAge !== undefined) {
          const observed = safeInteger(data.observedAtMillis);
          if (
            observed > nowMillis ||
            (type.maxAge !== undefined &&
              BigInt(nowMillis) - BigInt(observed) > BigInt(type.maxAge))
          )
            return unavailable();
        }
        value = normalize(type.type, data.value);
      } catch {
        return unavailable();
      }
    }
    resolved.set(path, value);
    return value;
  }

  async function checkPredicate(predicate: Predicate): Promise<boolean> {
    const { kind, name, subjectKind, historical } = predicate;
    const key = canonical({ kind, name, subjectKind, historical });
    if (checks.has(key)) return checks.get(key)!;
    const subject = selectSubject(identity, subjectKind);
    if (kind === "relation" && scope.resourceId === undefined) return forbidden();
    if (!check) return unavailable();
    const result = await dependency(signal, () =>
      check(Object.freeze({ ...predicate, subject, scope }), signal),
    );
    if (typeof result !== "boolean") return unavailable();
    checks.set(key, result);
    return result;
  }

  async function operand(value: TypedOperand): Promise<Value> {
    switch (value.kind) {
      case "literal":
        return value.value;
      case "attribute":
        return fact(value.path, declarations.get(value.path)!);
      case "now":
        return nowMillis;
      case "deadline":
        return addDeadline(
          (await operand(value.start)) as number,
          (await operand(value.duration)) as number,
        );
    }
  }

  async function visit(node: Rule): Promise<boolean> {
    checkCancellation(signal);
    switch (node.kind) {
      case "allOf":
      case "anyOf": {
        const results: boolean[] = [];
        // Errors in any branch block this decision. Do not Boolean-short-circuit lookups.
        for (const child of node.children) results.push(await visit(child));
        return node.kind === "allOf" ? results.every(Boolean) : results.some(Boolean);
      }
      case "not":
        return !(await visit(node.child));
      case "check":
        return checkPredicate(node.check);
      case "unexpired":
        return nowMillis < ((await operand(node.deadline)) as number);
      case "comparison":
        return compare(node.operator, await operand(node.left), await operand(node.right));
    }
  }

  const allowed = await visit(rule);
  checkCancellation(signal);
  if (!bind) return allowed;
  return {
    allowed,
    bindingDigest: digest(
      canonical({
        action,
        allowed,
        ...identity,
        scope,
        policyDigest,
        attributes: Object.fromEntries(resolved),
        checks: Object.fromEntries(checks),
      }),
    ),
  };
}
