import { randomUUID } from "node:crypto";
import { checkCancellation, HeimdallError } from "./errors.js";

const fields = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export function correlatedResults(body: unknown, ids: readonly string[]): boolean[] {
  if (
    !fields(body) ||
    Object.keys(body).length !== 1 ||
    !Object.hasOwn(body, "result") ||
    !fields(body.result) ||
    Object.keys(body.result).length !== ids.length
  )
    throw new HeimdallError("unavailable");
  const data = body.result;
  return ids.map((id) => {
    const item = data[id];
    // An item with a provider error is not evidence of a denial.
    if (
      !Object.hasOwn(data, id) ||
      !fields(item) ||
      Object.keys(item).length !== 1 ||
      !Object.hasOwn(item, "allowed") ||
      typeof item.allowed !== "boolean"
    )
      throw new HeimdallError("unavailable");
    return item.allowed;
  });
}

// One provider request. Callers keep the same deadline and audit parent across chunks.
export async function queryBatch(
  actions: readonly string[],
  permissions: Readonly<Record<string, string>>,
  user: string,
  workspace: string,
  modelId: string,
  send: (data: Record<string, unknown>) => Promise<unknown>,
  signal: AbortSignal,
  context?: Readonly<{ user: string; object: string; relation: string }>,
): Promise<boolean[]> {
  checkCancellation(signal);
  if (actions.length < 1 || actions.length > 50 || new Set(actions).size !== actions.length)
    throw new HeimdallError("invalid_argument");
  const checks = actions.map((action) => {
    if (!Object.hasOwn(permissions, action)) throw new HeimdallError("invalid_argument");
    return {
      correlation_id: randomUUID(),
      tuple_key: { user, object: "workspace:" + workspace, relation: permissions[action]! },
      ...(context ? { contextual_tuples: { tuple_keys: [context] } } : {}),
    };
  });
  const result = await send({
    authorization_model_id: modelId,
    consistency: "HIGHER_CONSISTENCY",
    checks,
  });
  checkCancellation(signal);
  return correlatedResults(
    result,
    checks.map((c) => c.correlation_id),
  );
}
