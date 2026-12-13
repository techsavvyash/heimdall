import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { readObjectJSON } from "../src/internal/object-json.js";
import { correlatedResults, queryBatch } from "../src/internal/permission-batch.js";

const cases = JSON.parse(
  readFileSync(
    new URL("../../../contracts/fixtures/permission-batch-v1.json", import.meta.url),
    "utf8",
  ),
) as { name: string; raw: string; expected: boolean[] | null }[];
const decode = (raw: string) => correlatedResults(readObjectJSON(raw), ["one", "two"]);
it.each(cases.filter((c) => c.expected))(
  "checks exact result coverage and correlation — $name",
  ({ raw, expected }) => {
    expect(decode(raw)).toEqual(expected);
  },
);
it.each(cases.filter((c) => !c.expected))("rejects ambiguous result — $name", ({ raw }) => {
  expect(() => decode(raw)).toThrow(/unavailable|invalid_argument/);
});
it("checks the full set of submitted IDs and pins every chunk", async () => {
  const permissions = Object.fromEntries(
    Array.from({ length: 50 }, (_, i) => ["edit" + i, "p_" + i]),
  );
  const calls = new Set<string>();
  const run = (actions: string[]) =>
    queryBatch(
      actions,
      permissions,
      "user:alice",
      "north",
      "model1",
      async (body) => {
        expect(body).toMatchObject({
          authorization_model_id: "model1",
          consistency: "HIGHER_CONSISTENCY",
        });
        const checks = body.checks as { tuple_key: unknown; correlation_id: string }[];
        const entries = checks.map(({ tuple_key, correlation_id }, i) => {
          expect(tuple_key).toEqual({
            user: "user:alice",
            object: "workspace:north",
            relation: "p_" + i,
          });
          expect(calls.has(correlation_id)).toBe(false);
          calls.add(correlation_id);
          return [correlation_id, { allowed: i % 2 === 0 }];
        });
        return { result: Object.fromEntries(entries.reverse()) };
      },
      new AbortController().signal,
    );
  for (const actions of [
    [],
    ["edit0", "edit0"],
    ["unknown"],
    [...Object.keys(permissions), "other"],
  ])
    await expect(run(actions)).rejects.toMatchObject({ code: "invalid_argument" });
  const expected = Object.keys(permissions).map((_, i) => i % 2 === 0);
  expect(await run(Object.keys(permissions))).toEqual(expected);
  expect(await run(Object.keys(permissions))).toEqual(expected);
  expect(calls.size).toBe(100);
});
