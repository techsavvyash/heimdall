import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { HeimdallError } from "../src/internal/errors.js";
import type { ExecutionContext } from "../src/internal/delegation/types.js";
import { checkTaskContext } from "../src/internal/execution/task-context.js";

const fixture = JSON.parse(
  readFileSync(
    new URL("../../../contracts/fixtures/execution-task-context.json", import.meta.url),
    "utf8",
  ),
) as {
  contexts: Record<string, ExecutionContext>;
  cases: {
    name: string;
    audited: string;
    current: string;
    changes: Partial<ExecutionContext>;
    allowed: boolean;
  }[];
};

it.each(fixture.cases)("$name", ({ audited, current, changes, allowed }) => {
  const before = fixture.contexts[audited]!;
  const after = { ...fixture.contexts[current]!, ...changes };
  const signal = new AbortController().signal;
  let code: string | undefined;
  try {
    checkTaskContext(before, after, signal);
  } catch (error) {
    if (!(error instanceof HeimdallError)) throw error;
    code = error.code;
  }
  expect(code).toBe(allowed ? undefined : "forbidden");
});

it("preserves cancellation even when the audited context still matches", () => {
  const task = fixture.contexts.delegated!;
  expect(() => checkTaskContext(task, task, AbortSignal.abort())).toThrow("cancelled");
});
