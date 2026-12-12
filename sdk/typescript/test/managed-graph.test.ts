import { readFileSync } from "node:fs";
import { it, expect } from "vitest";
import { exactTuple } from "../src/internal/model-binding.js";
import { readObjectJSON } from "../src/internal/object-json.js";

const f = JSON.parse(
  readFileSync(
    new URL("../../../contracts/fixtures/graph-edge-reads.json", import.meta.url),
    "utf8",
  ),
) as {
  tuple: Parameters<typeof exactTuple>[1];
  cases: { name: string; raw: string; allowed?: boolean }[];
};
const check = (raw: string) =>
  exactTuple(readObjectJSON(raw, true) as Record<string, unknown>, f.tuple);
it.each(f.cases.filter((c) => c.allowed === undefined))(
  "refuses ambiguous edge $name",
  ({ raw }) => {
    expect(() => check(raw)).toThrow(/invalid_argument|unavailable/);
  },
);
it.each(f.cases.filter((c) => c.allowed !== undefined))(
  "proves managed edge $name",
  ({ raw, allowed }) => {
    expect(check(raw)).toBe(allowed);
  },
);
