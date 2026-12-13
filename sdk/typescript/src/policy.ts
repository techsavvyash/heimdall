import {
  digest,
  evaluateRule,
  type PolicyDecision,
  type PolicyEvaluation,
} from "./internal/policy/evaluate.js";
import {
  compileModel,
  scopedAttribute,
  type CheckReference,
  type Expression,
  type Operand,
  type PolicyDeclarations,
  type PolicyDocument,
} from "./internal/policy/model.js";
import { jsonSource, yamlSource } from "./internal/policy/source.js";
import { invalid, type InputValue, type Scalar, type ValueType } from "./internal/policy/value.js";

export type {
  AttributeObservation,
  AttributeResolver,
  PolicyCheck,
  PolicyDecision,
  PolicyEvaluation,
  PolicyLookup,
  PolicyScope,
  PolicySubject,
} from "./internal/policy/evaluate.js";
export type {
  AttributeDeclaration,
  CheckKind,
  CheckReference,
  Expression,
  Operand,
  PolicyDeclarations,
  PolicyDocument,
  SubjectKind,
} from "./internal/policy/model.js";
export type { InputValue, Scalar, ValueType } from "./internal/policy/value.js";

export interface CompiledPolicy {
  readonly digest: string;
  readonly canonicalJSON: string;
  hasAction(action: string): boolean;
  evaluate(action: string, input: PolicyEvaluation): Promise<boolean>;
  evaluateBound(action: string, input: PolicyEvaluation): Promise<PolicyDecision>;
}

function compile(source: unknown, declarations: PolicyDeclarations): CompiledPolicy {
  const model = compileModel(source, declarations);
  const policyDigest = digest(model.canonicalJSON);
  const getRule = (action: string) => model.rules.get(action) ?? invalid();
  return Object.freeze({
    digest: policyDigest,
    canonicalJSON: model.canonicalJSON,
    hasAction: (action: string) => model.rules.has(action),
    async evaluate(action: string, input: PolicyEvaluation) {
      return (await evaluateRule(
        policyDigest,
        action,
        getRule(action),
        model.attributes,
        input,
        false,
      )) as boolean;
    },
    async evaluateBound(action: string, input: PolicyEvaluation) {
      return (await evaluateRule(
        policyDigest,
        action,
        getRule(action),
        model.attributes,
        input,
        true,
      )) as PolicyDecision;
    },
  });
}

export function compilePolicy(
  document: PolicyDocument,
  declarations: PolicyDeclarations,
): CompiledPolicy {
  return compile(document, declarations);
}
export function parsePolicyJSON(source: string, declarations: PolicyDeclarations): CompiledPolicy {
  return compile(jsonSource(source), declarations);
}
export function parsePolicyYAML(source: string, declarations: PolicyDeclarations): CompiledPolicy {
  return compile(yamlSource(source), declarations);
}

export const allOf = (...expressions: Expression[]): Expression => ({ allOf: expressions });
export const anyOf = (...expressions: Expression[]): Expression => ({ anyOf: expressions });
export const not = (expression: Expression): Expression => ({ not: expression });
export const unexpired = (deadline: Operand): Expression => ({ unexpired: deadline });
export const workspace = (name: CheckReference): Expression => ({ workspace: name });
export const role = (name: CheckReference): Expression => ({ role: name });
export const relation = (name: CheckReference): Expression => ({ relation: name });
export const attribute = (path: string): Operand => ({ attribute: path });
export const literal = (type: ValueType, value: InputValue): Operand => ({
  literal: { type, value },
});
export const now = (): Operand => ({ now: true });
export const deadline = (start: Operand, duration: Operand): Operand => ({
  deadline: [start, duration],
});
export const equal = (left: Operand, right: Operand): Expression => ({ equal: [left, right] });
export const lessThan = (left: Operand, right: Operand): Expression => ({
  lessThan: [left, right],
});
export const lessThanOrEqual = (left: Operand, right: Operand): Expression => ({
  lessThanOrEqual: [left, right],
});
export const greaterThan = (left: Operand, right: Operand): Expression => ({
  greaterThan: [left, right],
});
export const greaterThanOrEqual = (left: Operand, right: Operand): Expression => ({
  greaterThanOrEqual: [left, right],
});
export const inSet = (item: Operand, set: Operand): Expression => ({ in: [item, set] });

function subjectAttributes(scope: string): Record<Scalar, (name: string) => Operand> {
  return Object.freeze({
    boolean: (name: string) => scopedAttribute(scope, "boolean", name),
    string: (name: string) => scopedAttribute(scope, "string", name),
    integer: (name: string) => scopedAttribute(scope, "integer", name),
    duration: (name: string) => scopedAttribute(scope, "duration", name),
    timestamp: (name: string) => scopedAttribute(scope, "timestamp", name),
  });
}

export const actor = subjectAttributes("actor");
export const authority = subjectAttributes("authority");
export const initiator = subjectAttributes("initiator");
export const resource = subjectAttributes("resource");
export const workspaceAttributes = subjectAttributes("workspace");
