import {
  authorValue,
  canonical,
  duration,
  fields,
  invalid,
  normalize,
  record,
  safeInteger,
  valueType,
  type InputValue,
  type Scalar,
  type Value,
  type ValueType,
} from "./value.js";

export type SubjectKind = "actor" | "authority" | "initiator";
export type CheckKind = "workspace" | "role" | "relation";
export type CheckReference = string | { readonly name: string; readonly subject: SubjectKind };
export type AttributeDeclaration =
  | { readonly type: ValueType; readonly source: "perCall" }
  | { readonly type: ValueType; readonly source: "resolver"; readonly maxAge?: number | string };
type Comparison =
  | "equal"
  | "lessThan"
  | "lessThanOrEqual"
  | "greaterThan"
  | "greaterThanOrEqual"
  | "in";
export type Operand =
  | { readonly attribute: string; readonly type?: ValueType }
  | { readonly literal: { readonly type: ValueType; readonly value: InputValue } }
  | { readonly now: true }
  | { readonly deadline: readonly [Operand, Operand] };
export type Expression =
  | { readonly allOf: readonly Expression[] }
  | { readonly anyOf: readonly Expression[] }
  | { readonly not: Expression }
  | { readonly unexpired: Operand }
  | { readonly workspace: CheckReference }
  | { readonly role: CheckReference }
  | { readonly relation: CheckReference }
  | { readonly [K in Comparison]: { readonly [P in K]: readonly [Operand, Operand] } }[Comparison];
export interface PolicyDocument {
  readonly schemaVersion: 1;
  readonly attributes: Readonly<Record<string, AttributeDeclaration>>;
  readonly permissions: Readonly<Record<string, Expression>>;
}
export interface PolicyDeclarations {
  readonly actions: readonly string[];
  readonly workspacePermissions?: readonly string[];
  readonly roles?: readonly string[];
  readonly relations?: readonly string[];
}

export type Attribute = { type: ValueType; source: "perCall" | "resolver"; maxAge?: number };
type TypedOperand =
  | { kind: "attribute"; path: string; type: ValueType }
  | { kind: "literal"; value: Value; type: ValueType }
  | { kind: "now"; type: "timestamp" }
  | { kind: "deadline"; start: TypedOperand; duration: TypedOperand; type: "timestamp" };
export type Predicate = {
  kind: CheckKind;
  name: string;
  subjectKind: SubjectKind;
  historical: boolean;
};
export type Rule =
  | { kind: "allOf" | "anyOf"; children: Rule[] }
  | { kind: "not"; child: Rule }
  | { kind: "unexpired"; deadline: TypedOperand }
  | { kind: "check"; check: Predicate }
  | { kind: "comparison"; operator: Comparison; left: TypedOperand; right: TypedOperand };

const namePattern = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*(?![\s\S])/;
const pathPattern =
  /^(actor|authority|initiator|resource|workspace)\.[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)*(?![\s\S])/;
const comparisons: ReadonlySet<string> = new Set([
  "equal",
  "lessThan",
  "lessThanOrEqual",
  "greaterThan",
  "greaterThanOrEqual",
  "in",
]);

function subjectKind(value: unknown): SubjectKind {
  return value === "actor" || value === "authority" || value === "initiator" ? value : invalid();
}

function names(values: readonly string[]): Set<string> {
  if (!Array.isArray(values)) return invalid();
  const result = new Set<string>();
  for (const value of values) {
    if (typeof value !== "string" || !namePattern.test(value) || result.has(value))
      return invalid();
    result.add(value);
  }
  return result;
}

function path(value: unknown): string {
  return typeof value === "string" && pathPattern.test(value) ? value : invalid();
}

function single(value: unknown): [string, unknown] {
  const entries = Object.entries(record(value));
  return entries.length === 1 ? entries[0]! : invalid();
}

function pair(value: unknown): [unknown, unknown] {
  return Array.isArray(value) && value.length === 2 ? [value[0], value[1]] : invalid();
}

function sameType(left: ValueType, right: ValueType): boolean {
  return typeof left === "string"
    ? left === right
    : typeof right !== "string" && left.setOf === right.setOf;
}

function compileOperand(
  value: unknown,
  attributes: Map<string, Attribute>,
  depth: number,
): TypedOperand {
  if (depth >= 32) return invalid();
  const obj = record(value);
  if (Object.hasOwn(obj, "attribute")) {
    const ref = fields(obj, ["attribute"], ["type"]);
    const name = path(ref.attribute);
    const declaration = attributes.get(name);
    if (
      !declaration ||
      (Object.hasOwn(ref, "type") && !sameType(declaration.type, valueType(ref.type)))
    )
      return invalid();
    return { kind: "attribute", path: name, type: declaration.type };
  }
  const [operator, input] = single(obj);
  switch (operator) {
    case "literal": {
      const literal = fields(input, ["type", "value"]);
      const type = valueType(literal.type);
      return { kind: "literal", value: normalize(type, literal.value, true), type };
    }
    case "now":
      return input === true ? { kind: "now", type: "timestamp" } : invalid();
    case "deadline": {
      const items = pair(input);
      const start = compileOperand(items[0], attributes, depth + 1);
      const span = compileOperand(items[1], attributes, depth + 1);
      if (start.type !== "timestamp" || span.type !== "duration") return invalid();
      if (start.kind === "literal" && span.kind === "literal")
        addDeadline(start.value as number, span.value as number);
      return { kind: "deadline", start, duration: span, type: "timestamp" };
    }
    default:
      return invalid();
  }
}

export function addDeadline(start: number, span: number): number {
  return safeInteger(start + span);
}

function authorOperand(operand: TypedOperand): Operand {
  switch (operand.kind) {
    case "attribute":
      return { attribute: operand.path };
    case "literal":
      return { literal: { type: operand.type, value: authorValue(operand.type, operand.value) } };
    case "now":
      return { now: true };
    case "deadline":
      return { deadline: [authorOperand(operand.start), authorOperand(operand.duration)] };
  }
}

function compileCheck(
  kind: CheckKind,
  value: unknown,
  names: Set<string>,
  negative: boolean,
): Rule {
  const historical = kind === "relation" && negative;
  const ref = typeof value === "string" ? { name: value } : fields(value, ["name", "subject"]);
  const subject = Object.hasOwn(ref, "subject")
    ? subjectKind(ref.subject)
    : historical
      ? "actor"
      : "authority";
  if (typeof ref.name !== "string" || !names.has(ref.name) || (historical && subject !== "actor"))
    return invalid();
  return { kind: "check", check: { kind, name: ref.name, subjectKind: subject, historical } };
}

function compileRule(
  value: unknown,
  attributes: Map<string, Attribute>,
  names: Record<CheckKind, Set<string>>,
  depth: number,
  negative = false,
): Rule {
  if (depth >= 32) return invalid();
  const [operator, input] = single(value);
  switch (operator) {
    case "allOf":
    case "anyOf":
      if (!Array.isArray(input) || !input.length) return invalid();
      return {
        kind: operator,
        children: Array.from(input, (child) =>
          compileRule(child, attributes, names, depth + 1, negative),
        ),
      };
    case "not":
      return { kind: "not", child: compileRule(input, attributes, names, depth + 1, !negative) };
    case "unexpired": {
      const deadline = compileOperand(input, attributes, depth + 1);
      return deadline.type === "timestamp" ? { kind: "unexpired", deadline } : invalid();
    }
    case "workspace":
    case "role":
    case "relation":
      return compileCheck(operator, input, names[operator], negative);
  }
  if (!comparisons.has(operator)) return invalid();
  const items = pair(input);
  const left = compileOperand(items[0], attributes, depth + 1);
  const right = compileOperand(items[1], attributes, depth + 1);
  if (operator === "in") {
    if (
      typeof left.type !== "string" ||
      typeof right.type === "string" ||
      left.type !== right.type.setOf
    )
      return invalid();
  } else if (
    !sameType(left.type, right.type) ||
    (operator !== "equal" &&
      left.type !== "integer" &&
      left.type !== "duration" &&
      left.type !== "timestamp")
  )
    return invalid();
  return { kind: "comparison", operator: operator as Comparison, left, right };
}

function authorRule(rule: Rule): Record<string, unknown> {
  switch (rule.kind) {
    case "allOf":
    case "anyOf":
      return { [rule.kind]: rule.children.map(authorRule) };
    case "not":
      return { not: authorRule(rule.child) };
    case "unexpired":
      return { unexpired: authorOperand(rule.deadline) };
    case "comparison":
      return { [rule.operator]: [authorOperand(rule.left), authorOperand(rule.right)] };
    case "check":
      return { [rule.check.kind]: { name: rule.check.name, subject: rule.check.subjectKind } };
  }
}

export function compileModel(source: unknown, declarations: PolicyDeclarations) {
  const allowedActions = names(declarations?.actions);
  const checkNames = {
    workspace: names(declarations.workspacePermissions ?? []),
    role: names(declarations.roles ?? []),
    relation: names(declarations.relations ?? []),
  };
  const doc = fields(source, ["schemaVersion", "permissions"], ["attributes"]);
  if (doc.schemaVersion !== 1) return invalid();
  const attributes = new Map<string, Attribute>();
  for (const [key, value] of Object.entries(
    record(Object.hasOwn(doc, "attributes") ? doc.attributes : {}),
  )) {
    path(key);
    const raw = fields(value, ["type", "source"], ["maxAge"]);
    const type = valueType(raw.type);
    if (raw.source !== "perCall" && raw.source !== "resolver") return invalid();
    const attribute: Attribute = { source: raw.source, type };
    if (Object.hasOwn(raw, "maxAge")) {
      if (raw.source !== "resolver") return invalid();
      attribute.maxAge = duration(raw.maxAge);
    }
    attributes.set(key, attribute);
  }
  const rules = new Map<string, Rule>();
  for (const [action, expression] of Object.entries(record(doc.permissions))) {
    if (!allowedActions.has(action)) return invalid();
    rules.set(action, compileRule(expression, attributes, checkNames, 0));
  }
  if (!rules.size) return invalid();
  const canonicalJSON = canonical({
    schemaVersion: 1,
    attributes: Object.fromEntries(attributes),
    permissions: Object.fromEntries(Array.from(rules, ([name, rule]) => [name, authorRule(rule)])),
  });
  return { canonicalJSON, attributes, rules };
}

export function compare(operator: Comparison, left: Value, right: Value): boolean {
  switch (operator) {
    case "equal":
      return Array.isArray(left) ? canonical(left) === canonical(right) : left === right;
    case "in":
      return (right as readonly Value[]).includes(left);
    case "lessThan":
      return (left as number) < (right as number);
    case "lessThanOrEqual":
      return (left as number) <= (right as number);
    case "greaterThan":
      return (left as number) > (right as number);
    case "greaterThanOrEqual":
      return (left as number) >= (right as number);
  }
}

export function scopedAttribute(scope: string, type: Scalar, name: string): Operand {
  return { attribute: `${scope}.${name}`, type };
}

export type { TypedOperand };
