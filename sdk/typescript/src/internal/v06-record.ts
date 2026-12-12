import { HeimdallError } from "./errors.js";
import { decodeIdentity } from "./identity-encoding.js";

type Scope = { productId: string; environment: string; workspaceId?: string };
type WorkspaceScope = Scope & { workspaceId: string };
type MemberReference<K extends string, S extends Scope = Scope> = {
  formatVersion: 1;
  kind: K;
  scope: S;
  id: string;
};
type Principal = MemberReference<"human" | "agent">;
type RecordKind =
  | "client"
  | "session_family"
  | "credential"
  | "execution"
  | "membership_generation"
  | "policy";
type RecordSelection = { kind: RecordKind; scope: Scope; id: string; revision: number };
type Header<K extends RecordKind, S extends Scope = Scope> = MemberReference<K, S> & {
  revision: number;
};
type SessionFamilyGenerations = {
  product: number;
  client: number;
  principal: number;
  sessionFamily: number;
};
type ExecutionMode =
  | { mode: "independent" }
  | { mode: "delegated"; grant: MemberReference<"grant", WorkspaceScope> }
  | {
      mode: "instructed";
      initiator: Principal;
      instruction: MemberReference<"instruction", WorkspaceScope>;
    };
type V06Record =
  | (Header<"client"> & {
      issuer: string;
      providerClientId: string;
      audience: string;
      state: "active" | "disabled";
    })
  | (Header<"session_family"> & {
      issuer: string;
      principal: MemberReference<"human">;
      client: MemberReference<"client">;
      authenticatedAt: number;
      startedAt: number;
      expiresAt: number;
      generations: SessionFamilyGenerations;
    })
  | (Header<"credential"> & {
      agent: MemberReference<"agent">;
      issuer: string;
      subject: string;
      state: "active" | "revoked";
    })
  | (Header<"execution", WorkspaceScope> &
      ExecutionMode & {
        client: MemberReference<"client">;
        executor: Principal;
        authority: Principal;
        bindingDigest: string;
        expiresAt: number;
      })
  | (Header<"membership_generation", WorkspaceScope> & {
      principal: Principal;
      generation: number;
      state: "active" | "removed";
    })
  | (Header<"policy"> & {
      modelId: string;
      manifestDigest: string;
      modelDigest: string;
      provenance: "product_default" | "workspace_override";
    });

const invalid = (): never => {
  throw new HeimdallError("invalid_argument");
};
type Fields = { [key: string]: unknown };

function object(
  value: unknown,
  required?: readonly string[],
  optional: readonly string[] = [],
): Fields {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return invalid();
  const fields = value as Fields;
  if (
    required &&
    (required.some((key) => !Object.hasOwn(fields, key)) ||
      Object.keys(fields).some((key) => !required.includes(key) && !optional.includes(key)))
  )
    return invalid();
  return fields;
}

function token(value: unknown, max = 128): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= max &&
    !/[^A-Za-z0-9_-]/.test(value)
  );
}

function text(value: unknown, max: number): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    !value.includes("\0") &&
    Buffer.byteLength(value) <= max
  );
}

function digest(value: unknown): value is string {
  return typeof value === "string" && value.length === 64 && !/[^a-f0-9]/.test(value);
}

function integer(value: unknown, min: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min;
}

function sameScope(a: Scope, b: Scope): boolean {
  return (
    a.productId === b.productId &&
    a.environment === b.environment &&
    a.workspaceId === b.workspaceId
  );
}

function readScope(value: unknown, workspace: "required" | "absent" | "optional"): Scope {
  const fields = object(
    value,
    ["productId", "environment"],
    workspace === "absent" ? [] : ["workspaceId"],
  );
  const { productId, environment, workspaceId } = fields;
  if (!token(productId, 64) || !token(environment, 64)) return invalid();
  if (Object.hasOwn(fields, "workspaceId")) {
    if (!token(workspaceId)) return invalid();
    return { productId, environment, workspaceId };
  }
  if (workspace === "required") return invalid();
  return { productId, environment };
}

function humanIssuer(value: unknown): string {
  if (typeof value !== "string") return invalid();
  try {
    return decodeIdentity(value).issuer;
  } catch {
    return invalid();
  }
}

function reference(
  value: unknown,
  kinds: readonly string[],
  scope: Scope,
  workspace = false,
): Fields {
  const ref = object(value, ["formatVersion", "kind", "scope", "id"]);
  if (ref.formatVersion !== 1 || typeof ref.kind !== "string" || !kinds.includes(ref.kind))
    return invalid();
  const actual = readScope(ref.scope, workspace ? "required" : "absent");
  const expected = workspace
    ? scope
    : { productId: scope.productId, environment: scope.environment };
  if (!sameScope(actual, expected)) return invalid();
  if (ref.kind === "human") humanIssuer(ref.id);
  else if (!token(ref.id)) return invalid();
  return ref;
}

// JSON.parse establishes grammar. Scan the original lexemes before accepting
// a decoded number or member name, so rounding and duplicate keys fail closed.
function readJSON(source: string): unknown {
  if (Buffer.byteLength(source) > 256 * 1024 || !source.isWellFormed()) return invalid();
  let value: unknown;
  try {
    value = JSON.parse(source);
  } catch {
    return invalid();
  }
  const keys: Set<string>[] = [];
  let lastString = "";
  const tokens = /"(?:[^"\\]|\\[\s\S])*"|[{}[\]:]|-?[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/g;
  for (const [lexeme] of source.matchAll(tokens)) {
    switch (lexeme) {
      case "{":
        if (keys.length >= 32) return invalid();
        keys.push(new Set());
        break;
      case "}":
        keys.pop();
        break;
      case "[":
        return invalid();
      case ":": {
        const names = keys.at(-1)!;
        if (names.has(lastString)) return invalid();
        names.add(lastString);
        break;
      }
      default:
        if (lexeme.startsWith('"')) {
          lastString = JSON.parse(lexeme) as string;
          if (!lastString.isWellFormed()) return invalid();
        } else {
          const number = Number(lexeme);
          if (!Number.isSafeInteger(number) || String(number) !== lexeme) return invalid();
        }
    }
  }
  return value;
}

const header = ["formatVersion", "kind", "scope", "id", "revision"] as const;
const principals = ["human", "agent"] as const;

function validateExecution(body: Fields, scope: Scope): void {
  const required = [
    ...header,
    "client",
    "executor",
    "authority",
    "bindingDigest",
    "expiresAt",
    "mode",
  ];
  switch (body.mode) {
    case "independent":
      object(body, required);
      break;
    case "delegated":
      object(body, [...required, "grant"]);
      reference(body.grant, ["grant"], scope, true);
      break;
    case "instructed":
      object(body, [...required, "initiator", "instruction"]);
      reference(body.initiator, principals, scope);
      reference(body.instruction, ["instruction"], scope, true);
      break;
    default:
      return invalid();
  }
  reference(body.client, ["client"], scope);
  const executor = reference(body.executor, principals, scope);
  const authority = reference(body.authority, principals, scope);
  const sameAuthority = executor.kind === authority.kind && executor.id === authority.id;
  if (
    sameAuthority === (body.mode === "delegated") ||
    !digest(body.bindingDigest) ||
    !integer(body.expiresAt, 1)
  )
    return invalid();
}

// Selection comes from the trusted operation context, never from the record.
// A decoded payload establishes no identity, grant or current storage state.
export function parseV06Record(source: string, expected: RecordSelection): V06Record {
  const body = object(readJSON(source));
  const { kind, formatVersion, id, revision } = body;
  if (
    formatVersion !== 1 ||
    kind !== expected.kind ||
    !token(id) ||
    id !== expected.id ||
    !integer(revision, 1) ||
    !integer(expected.revision, 1)
  )
    return invalid();
  const workspace =
    kind === "execution" || kind === "membership_generation"
      ? "required"
      : kind === "policy"
        ? "optional"
        : "absent";
  const scope = readScope(body.scope, workspace);
  if (!sameScope(scope, expected.scope)) return invalid();
  switch (kind) {
    case "client":
      object(body, [...header, "issuer", "providerClientId", "audience", "state"]);
      if (
        !text(body.issuer, 2048) ||
        !text(body.audience, 2048) ||
        !text(body.providerClientId, 128) ||
        !/^[A-Za-z0-9_-]+(?:@[A-Za-z0-9_-]+)?$/.test(body.providerClientId) ||
        /[^A-Za-z0-9_@-]/.test(body.providerClientId) ||
        (body.state !== "active" && body.state !== "disabled")
      )
        return invalid();
      break;
    case "session_family": {
      object(body, [
        ...header,
        "issuer",
        "principal",
        "client",
        "authenticatedAt",
        "startedAt",
        "expiresAt",
        "generations",
      ]);
      const principal = reference(body.principal, ["human"], scope);
      reference(body.client, ["client"], scope);
      const { authenticatedAt, startedAt, expiresAt } = body;
      const generations = object(body.generations, [
        "product",
        "client",
        "principal",
        "sessionFamily",
      ]);
      if (
        !text(body.issuer, 2048) ||
        humanIssuer(principal.id) !== body.issuer ||
        !integer(authenticatedAt, 0) ||
        !integer(startedAt, authenticatedAt) ||
        !integer(expiresAt, 1) ||
        expiresAt <= startedAt ||
        Object.values(generations).some((value) => !integer(value, 0))
      )
        return invalid();
      break;
    }
    case "credential":
      object(body, [...header, "agent", "issuer", "subject", "state"]);
      reference(body.agent, ["agent"], scope);
      if (
        !text(body.issuer, 2048) ||
        !text(body.subject, 1024) ||
        (body.state !== "active" && body.state !== "revoked")
      )
        return invalid();
      break;
    case "execution":
      validateExecution(body, scope);
      break;
    case "membership_generation":
      object(body, [...header, "principal", "generation", "state"]);
      reference(body.principal, principals, scope);
      if (!integer(body.generation, 1) || (body.state !== "active" && body.state !== "removed"))
        return invalid();
      break;
    case "policy":
      object(body, [...header, "modelId", "manifestDigest", "modelDigest", "provenance"]);
      if (
        !token(body.modelId) ||
        !digest(body.manifestDigest) ||
        !digest(body.modelDigest) ||
        (body.provenance !== "product_default" &&
          (body.provenance !== "workspace_override" || scope.workspaceId === undefined))
      )
        return invalid();
      break;
    default:
      return invalid();
  }
  if (revision !== expected.revision) throw new HeimdallError("conflict");
  return body as V06Record;
}
