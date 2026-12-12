import { HeimdallError } from "../errors.js";

export type Scalar = "boolean" | "string" | "integer" | "duration" | "timestamp";
export type ValueType = Scalar | { readonly setOf: Scalar };
export type InputValue = boolean | string | number | readonly (boolean | string | number)[];
export type Value = boolean | string | number | readonly (boolean | string | number)[];
export type Fields = Record<string, unknown>;

export const invalid = (): never => {
  throw new HeimdallError("invalid_argument");
};

export function record(value: unknown): Fields {
  if (
    value === null ||
    typeof value !== "object" ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(value) as object | null)
  )
    return invalid();
  return value as Fields;
}

export function fields(
  value: unknown,
  required: readonly string[],
  optional: readonly string[] = [],
) {
  const obj = record(value);
  if (
    !required.every((key) => Object.hasOwn(obj, key)) ||
    Object.keys(obj).some((key) => !required.includes(key) && !optional.includes(key))
  )
    return invalid();
  return obj;
}

const scalarTypes: readonly Scalar[] = ["boolean", "string", "integer", "duration", "timestamp"];
export function valueType(value: unknown): ValueType {
  if (typeof value === "string" && (scalarTypes as readonly string[]).includes(value))
    return value as Scalar;
  const { setOf } = fields(value, ["setOf"]);
  if (typeof setOf !== "string" || !(scalarTypes as readonly string[]).includes(setOf))
    return invalid();
  return { setOf: setOf as Scalar };
}

export function safeInteger(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) return invalid();
  return value === 0 ? 0 : value;
}

const units = new Map([
  ["ms", 1n],
  ["s", 1000n],
  ["m", 60000n],
  ["h", 3600000n],
  ["d", 86400000n],
]);
export function duration(input: unknown): number {
  if (typeof input !== "string") {
    const number = safeInteger(input);
    return number >= 0 ? number : invalid();
  }
  const match = /^(0|[1-9][0-9]*)(ms|s|m|h|d)(?![\s\S])/.exec(input);
  if (!match || match[1]!.length > 16) return invalid();
  const exact = BigInt(match[1]!) * units.get(match[2]!)!;
  return exact <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(exact) : invalid();
}

function timestamp(value: unknown): number {
  if (typeof value !== "string") return invalid();
  const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,3}))?Z(?![\s\S])/.exec(value);
  if (!match) return invalid();
  const canonical = `${match[1]}.${(match[2] ?? "").padEnd(3, "0")}Z`;
  const millis = Date.parse(canonical);
  return Number.isSafeInteger(millis) && new Date(millis).toISOString() === canonical
    ? millis
    : invalid();
}

function scalar(type: Scalar, value: unknown, configuration: boolean): boolean | string | number {
  switch (type) {
    case "string":
      return typeof value === "string" && value.isWellFormed() ? value : invalid();
    case "boolean":
      return typeof value === "boolean" ? value : invalid();
    case "timestamp":
      return timestamp(value);
    case "duration":
      return duration(configuration ? value : safeInteger(value));
    case "integer":
      return safeInteger(value);
  }
}

export function canonical(value: unknown): string {
  const sort = (node: unknown): unknown => {
    if (node === null || typeof node !== "object") return node;
    if (Array.isArray(node)) return node.map(sort);
    const obj = node as Fields;
    return Object.fromEntries(
      Object.keys(obj)
        .sort()
        .map((key) => [key, sort(obj[key])]),
    );
  };
  return JSON.stringify(sort(value))
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

export function normalize(type: ValueType, value: unknown, configuration = false): Value {
  if (typeof type === "string") return scalar(type, value, configuration);
  if (!Array.isArray(value)) return invalid();
  const set = [...new Set(Array.from(value, (item) => scalar(type.setOf, item, configuration)))];
  return set.sort((left, right) =>
    Buffer.compare(Buffer.from(canonical(left)), Buffer.from(canonical(right))),
  );
}

export function authorValue(type: ValueType, value: Value): Value {
  if (type === "timestamp") return new Date(value as number).toISOString();
  if (typeof type !== "string" && type.setOf === "timestamp")
    return (value as readonly number[]).map((millis) => new Date(millis).toISOString());
  return value;
}
