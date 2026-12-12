import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { parseV06Record } from "../src/internal/v06-record.js";

type Selection = Parameters<typeof parseV06Record>[1];
type SchemaCase = { name: string; value: Record<string, unknown> & Selection; valid: boolean };
type SemanticCase = {
  name: string;
  record: string;
  code: string;
  patch?: Record<string, unknown>;
  expected?: Partial<Selection>;
  raw?: string;
};
const read = <T>(name: string): T =>
  JSON.parse(
    readFileSync(new URL("../../../contracts/fixtures/" + name, import.meta.url), "utf8"),
  ) as T;
const records = read<SchemaCase[]>("schemas/v06-record.json");
const byName = new Map(records.map((item) => [item.name, item.value]));
const selection = ({ kind, scope, id, revision }: Selection): Selection => ({
  kind,
  scope,
  id,
  revision,
});

it.each(records.filter((item) => item.valid))("decodes $name", ({ value }) => {
  expect(parseV06Record(JSON.stringify(value), selection(value))).toEqual(value);
});

it.each(records.filter((item) => !item.valid))("rejects $name", ({ value }) => {
  expect(() => parseV06Record(JSON.stringify(value), selection(value))).toThrow("invalid_argument");
});

it.each(read<SemanticCase[]>("v06-records.json"))("rejects $name", (entry) => {
  const base = byName.get(entry.record);
  expect(base).toBeDefined();
  const expected = { ...selection(base!), ...entry.expected };
  const input = entry.raw ?? JSON.stringify({ ...base, ...entry.patch });
  expect(() => parseV06Record(input, expected)).toThrow(entry.code);
});

it("rejects a malformed native string", () => {
  const value = byName.get("registered client")!;
  const raw = JSON.stringify(value).replace('"app"', '"\ud800"');
  expect(() => parseV06Record(raw, selection(value))).toThrow("invalid_argument");
});
