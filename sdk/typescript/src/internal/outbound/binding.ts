import { auditDigest } from "../audit-receipts.js";
import { HeimdallError } from "../errors.js";

export const invalid = (): never => {
  throw new HeimdallError("invalid_argument");
};
export const forbidden = (): never => {
  throw new HeimdallError("forbidden");
};

export function token(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}(?![\s\S])/.test(value);
}

export function permission(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 128 &&
    /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*(?![\s\S])/.test(value)
  );
}

export function digest(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}(?![\s\S])/.test(value);
}

function compareKeys(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left), Buffer.from(right));
}

function capture(value: unknown, depth: number): { value: unknown; binding: unknown } {
  if (depth > 16) return invalid();
  if (
    value === null ||
    typeof value === "boolean" ||
    typeof value === "string" ||
    typeof value === "number"
  )
    return { value, binding: value };
  if (Array.isArray(value)) {
    const items = Array.from(value, (item) => capture(item, depth + 1));
    return {
      value: Object.freeze(items.map((item) => item.value)),
      binding: ["array", ...items.map((item) => item.binding)],
    };
  }
  if (
    typeof value !== "object" ||
    ![null, Object.prototype].includes(Object.getPrototypeOf(value) as object | null)
  )
    return invalid();
  const items = Object.keys(value)
    .sort(compareKeys)
    .map((key) => {
      const property = Object.getOwnPropertyDescriptor(value, key);
      if (!property || !("value" in property)) return invalid();
      return { key, ...capture(property.value, depth + 1) };
    });
  return {
    value: Object.freeze(Object.fromEntries(items.map(({ key, value }) => [key, value]))),
    binding: ["object", ...items.map(({ key, binding }) => [key, binding])],
  };
}

// Dispatch data is a JSON value. Tag array and object encodings so arbitrary
// field names retain their literal meaning inside the portable fingerprint.
export function snapshot<T>(input: T) {
  const captured = capture(input, 0);
  return { value: captured.value as T, digest: auditDigest({ value: captured.binding }) };
}
