import type { BindingScope } from "../binding.js";
import { validClientId } from "../endpoints.js";
import { checkCancellation, HeimdallError } from "../errors.js";
import type { ClientLimits, LimitRange, Options, WorkspacePolicy, WorkspaceRule } from "./types.js";

export const invalid = () => new HeimdallError("invalid_argument");
export const denied = () => new HeimdallError("unauthenticated");
export const unavailable = () => new HeimdallError("unavailable");
export const identifier = (v: unknown): v is string =>
  typeof v === "string" && v.length > 0 && v.length <= 128 && !/[^A-Za-z0-9_-]/.test(v);
export const millis = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0;

function duration(v: unknown): v is number {
  return millis(v) && v <= Number.MAX_SAFE_INTEGER - Date.now() - 10000;
}

function range(v: LimitRange | undefined): LimitRange | undefined {
  if (v === undefined) return v;
  if (
    !v ||
    !duration(v.minMs) ||
    !duration(v.maxMs) ||
    v.minMs > v.maxMs ||
    (v.defaultMs !== undefined && !within(v.defaultMs, v))
  )
    throw invalid();
  return Object.freeze({ minMs: v.minMs, maxMs: v.maxMs, defaultMs: v.defaultMs });
}

function within(value: unknown, bound?: LimitRange): value is number {
  return bound !== undefined && duration(value) && value >= bound.minMs && value <= bound.maxMs;
}

// Bound trusted callbacks even if a product integration forgets to observe
// cancellation. The callback also receives the same signal for its own work.
export async function dependency<T>(
  caller: AbortSignal,
  use: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const signal = AbortSignal.any([caller, AbortSignal.timeout(5000)]);
  checkCancellation(signal);
  let abort!: () => void;
  try {
    const result = await Promise.race([
      Promise.resolve().then(() => {
        checkCancellation(signal);
        return use(signal);
      }),
      new Promise<never>((_, reject) => {
        abort = () => {
          try {
            checkCancellation(signal);
          } catch (error) {
            reject(error);
          }
        };
        signal.addEventListener("abort", abort, { once: true });
      }),
    ]);
    checkCancellation(signal);
    return result;
  } catch (error) {
    checkCancellation(signal);
    if (error instanceof HeimdallError) throw new HeimdallError(error.code, error.operationId);
    throw unavailable();
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

export function copyPolicies(options: Options) {
  if (!options || !options.clients || typeof options.clients !== "object") throw invalid();
  const clients = new Map<string, ClientLimits>();
  for (const [id, v] of Object.entries(options.clients)) {
    if (
      !validClientId(id) ||
      !v ||
      !duration(v.absoluteMs) ||
      !duration(v.idleMs) ||
      v.idleMs > v.absoluteMs
    )
      throw invalid();
    clients.set(id, Object.freeze({ absoluteMs: v.absoluteMs, idleMs: v.idleMs }));
  }
  const agentClients = new Set<string>();
  if (options.agentClients !== undefined) {
    if (!Array.isArray(options.agentClients)) throw invalid();
    for (const id of options.agentClients) {
      if (!validClientId(id) || agentClients.has(id)) throw invalid();
      agentClients.add(id);
    }
  }
  if (clients.size === 0 && agentClients.size === 0) throw invalid();
  const workspace = options.workspace;
  if (workspace === undefined) return { clients, agentClients };
  if (!workspace || typeof workspace.resolve !== "function") throw invalid();
  return {
    clients,
    agentClients,
    workspace: {
      authenticationAge: range(workspace.authenticationAge),
      idle: range(workspace.idle),
      resolve: workspace.resolve.bind(workspace),
    },
  };
}

export async function resolveWorkspace(
  policy: WorkspacePolicy | undefined,
  scope: BindingScope,
  workspaceId: string | undefined,
  signal: AbortSignal,
): Promise<WorkspaceRule | undefined> {
  if (workspaceId === undefined) return;
  if (!identifier(workspaceId)) throw invalid();
  const rule = policy
    ? await dependency(signal, (inner) =>
        policy.resolve(Object.freeze({ ...scope, workspaceId }), inner),
      )
    : null;
  if (
    rule !== null &&
    (!rule ||
      !millis(rule.revision) ||
      (rule.authenticationAgeMs !== undefined &&
        !within(rule.authenticationAgeMs, policy?.authenticationAge)) ||
      (rule.idleMs !== undefined && !within(rule.idleMs, policy?.idle)))
  )
    throw unavailable();
  return {
    revision: rule?.revision ?? 0,
    authenticationAgeMs: rule?.authenticationAgeMs ?? policy?.authenticationAge?.defaultMs,
    idleMs: rule?.idleMs ?? policy?.idle?.defaultMs,
  };
}
