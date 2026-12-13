import { createHash, randomBytes } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { validateEndpoint, validClientId } from "./endpoints.js";
import { checkCancellation, HeimdallError } from "./errors.js";
import { decodeIdentity, encodeIdentity } from "./identity-encoding.js";
import { readSnapshot, transaction } from "./postgres/query.js";

// This internal port sits after provider verification and client authentication.
// Never construct evidence or management authorization from a request body.
export type BindingScope = Readonly<{
  productId: string;
  environment: string;
  issuer: string;
  clientId: string;
  audience: string;
}>;
export type ProviderEvidence = Readonly<{
  issuer: string;
  subject: string;
  kind: "human" | "machine";
  clientId: string;
  audience: readonly string[];
  active: boolean;
  expiresAt: number;
  source: "authorization_code" | "refresh" | "machine_assertion";
  proofId: string;
  flowDigest?: string;
  keyId?: string;
}>;
type Owner = { actor: string; operationId: string };
type Machine = {
  registration: { kind: "machine"; issuer: string; subject: string; keyIds: readonly string[] };
  credentialId: string;
  agentId: string;
};
type Execution = { credentialId?: string; executionId?: string };
type Issue = Execution & {
  flow: string;
  evidence: ProviderEvidence;
  expiresAt: number;
  refreshDigest?: string;
};
type Refresh = {
  handle: string;
  attempt: string;
  evidence: ProviderEvidence;
  refreshDigest: string;
};
type Revoke = Owner & {
  targetType: "client" | "family" | "credential" | "agent" | "human" | "execution" | "product";
  targetId: string;
};
type BoundFamily = Readonly<
  {
    familyId: string;
    kind: "human" | "agent";
    principal: string;
    revision: number;
    issuedAt: number;
    expiresAt: number;
  } & Execution
>;
type Receipt = Readonly<{ revision: number; replayed: boolean }>;
type Row = Record<string, unknown>;
const digest = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const secret = () => randomBytes(32).toString("base64url");
const invalid = (): never => {
  throw new HeimdallError("invalid_argument");
};
const refuse = (): never => {
  throw new HeimdallError("unauthenticated");
};
const unavailable = (): never => {
  throw new HeimdallError("unavailable");
};
const identifier = (v: unknown, max = 128): v is string =>
  typeof v === "string" && v.length > 0 && v.length <= max && !/[^a-zA-Z0-9_-]/.test(v);
const hex = (v: unknown): v is string =>
  typeof v === "string" && v.length === 64 && !/[^0-9a-f]/.test(v);
const timestamp = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0;
const subject = (v: unknown): v is string =>
  typeof v === "string" &&
  v.length > 0 &&
  v.isWellFormed() &&
  !v.includes("\0") &&
  Buffer.byteLength(v) <= 1024;
export function hashSecret(value: string) {
  if (!identifier(value, 43) || value.length !== 43) return refuse();
  const bytes = Buffer.from(value, "base64url");
  if (bytes.length !== 32 || bytes.toString("base64url") !== value) return refuse();
  return digest(bytes);
}
function exactIssuer(value: string) {
  try {
    validateEndpoint(value, value.startsWith("http://127.0.0.1:") ? "loopback" : "production");
    const url = new URL(value);
    return (
      Buffer.byteLength(value) <= 2048 &&
      url.origin === value &&
      (url.protocol === "https:" ||
        (url.protocol === "http:" && url.hostname === "127.0.0.1" && url.port !== ""))
    );
  } catch {
    return false;
  }
}
function checkEvidence(
  scope: BindingScope,
  proof: ProviderEvidence,
  source: ProviderEvidence["source"],
) {
  if (
    !proof ||
    proof.active !== true ||
    proof.issuer !== scope.issuer ||
    proof.source !== source ||
    (source === "refresh" && proof.flowDigest !== undefined && proof.flowDigest !== "") ||
    !subject(proof.subject) ||
    !timestamp(proof.expiresAt) ||
    proof.expiresAt <= Date.now() ||
    !hex(proof.proofId) ||
    !Array.isArray(proof.audience) ||
    !proof.audience.every((a) => typeof a === "string" && a.length > 0) ||
    !proof.audience.includes(scope.audience) ||
    (source === "machine_assertion"
      ? proof.kind !== "machine" || proof.clientId !== proof.subject
      : proof.kind !== "human" || proof.clientId !== scope.clientId)
  )
    return refuse();
  return { proof: proof.proofId, accessUntil: proof.expiresAt };
}
function management(input: Owner) {
  if (!identifier(input?.actor) || !identifier(input.operationId)) return invalid();
  return { actor: input.actor, operationId: input.operationId };
}
function family(issuer: string, row: Row): BoundFamily {
  const { familyId, kind, principal, revision, issuedAt, expiresAt, credentialId, executionId } =
    row;
  if (
    typeof familyId !== "string" ||
    familyId.length !== 32 ||
    /[^0-9a-f]/.test(familyId) ||
    !timestamp(revision) ||
    !timestamp(issuedAt) ||
    !timestamp(expiresAt) ||
    expiresAt <= issuedAt ||
    typeof principal !== "string" ||
    principal.length === 0
  )
    return unavailable();
  if (kind === "human" && credentialId === undefined && executionId === undefined) {
    try {
      const decoded = decodeIdentity(principal);
      if (decoded.issuer !== issuer || !subject(decoded.subject)) return unavailable();
    } catch {
      return unavailable();
    }
    return Object.freeze({ familyId, kind, principal, revision, issuedAt, expiresAt });
  }
  if (
    kind === "agent" &&
    identifier(principal) &&
    identifier(credentialId) &&
    identifier(executionId)
  )
    return Object.freeze({
      familyId,
      kind,
      principal,
      revision,
      issuedAt,
      expiresAt,
      credentialId,
      executionId,
    });
  return unavailable();
}
function receipt({ revision, replayed }: Row): Receipt {
  if (
    typeof revision !== "number" ||
    !Number.isSafeInteger(revision) ||
    revision < 0 ||
    typeof replayed !== "boolean"
  )
    return unavailable();
  return Object.freeze({ revision, replayed });
}
function result(rows: { result: Row }[]): Row {
  if (rows.length !== 1 || !rows[0]?.result || typeof rows[0].result !== "object")
    return unavailable();
  const value = rows[0].result;
  switch (value.code) {
    case undefined:
      return value;
    case "conflict":
    case "invalid_argument":
    case "unauthenticated":
    case "unavailable":
    case "audit_unavailable":
      throw new HeimdallError(value.code);
    default:
      return unavailable();
  }
}

// Links a backend-held session to a live authority record. The encrypted
// session store continues to own tokens. A public management ID is never a
// session handle, and provider refresh can only advance an existing family.
export class PostgresBindings {
  readonly #scope: BindingScope;
  constructor(
    private readonly pool: Pool,
    scope: BindingScope,
    private readonly applyProjection?: (request: Row, signal: AbortSignal) => Promise<Row>,
  ) {
    if (
      !scope ||
      !identifier(scope.productId, 64) ||
      !identifier(scope.environment, 64) ||
      !validClientId(scope.clientId) ||
      !identifier(scope.audience) ||
      !exactIssuer(scope.issuer)
    )
      invalid();
    const { productId, environment, issuer, clientId, audience } = scope;
    this.#scope = Object.freeze({ productId, environment, issuer, clientId, audience });
  }

  async #apply(fields: Row, signal: AbortSignal) {
    const request = { ...fields, ...this.#scope, version: 1 };
    if (this.applyProjection) return this.applyProjection(request, signal);
    const sql = "SELECT heimdall_bindings.apply($1::jsonb) AS result";
    const values = [JSON.stringify(request)];
    try {
      // Inspect denials after COMMIT. A rejected or replayed issue attempt
      // still consumes its one-time flow.
      const execute = async (client: PoolClient) => {
        // A disconnected application does not necessarily stop a blocked
        // database statement. Bound the wait on the server as well.
        await client.query(
          "SET LOCAL lock_timeout='4s'; SET LOCAL statement_timeout='4s'; SET LOCAL idle_in_transaction_session_timeout='5s'",
        );
        checkCancellation(signal);
        return (await client.query<{ result: Row }>(sql, values)).rows;
      };
      const rows =
        fields.op === "verify"
          ? await readSnapshot(this.pool, execute, signal, "read committed")
          : await transaction(this.pool, execute, signal);
      return result(rows);
    } catch (error) {
      if (
        error instanceof HeimdallError &&
        error.code === "outcome_unknown" &&
        identifier(fields.operationId)
      )
        throw new HeimdallError(error.code, fields.operationId);
      throw error;
    }
  }

  async begin(signal: AbortSignal, binding: Execution = {}) {
    checkCancellation(signal);
    const { credentialId, executionId } = binding;
    if (
      (credentialId !== undefined || executionId !== undefined) &&
      (!identifier(credentialId) || !identifier(executionId))
    )
      return invalid();
    const flow = secret();
    await this.#apply({ op: "begin", credentialId, executionId, flow: hashSecret(flow) }, signal);
    return { flow };
  }
  async issue(input: Issue, signal: AbortSignal) {
    checkCancellation(signal);
    if (!timestamp(input?.expiresAt)) return invalid();
    const { flow, evidence, expiresAt, credentialId, executionId, refreshDigest } = input;
    const handle = secret();
    const actor: Row = {};
    const machine = evidence?.kind === "machine";
    const facts = checkEvidence(
      this.#scope,
      evidence,
      machine ? "machine_assertion" : "authorization_code",
    );
    const flowDigest = hashSecret(flow);
    if (evidence.flowDigest !== flowDigest) return refuse();
    const identity = encodeIdentity(this.#scope.issuer, evidence.subject);
    if (machine) {
      if (!identifier(credentialId) || !identifier(executionId) || refreshDigest !== undefined)
        return refuse();
      if (!identifier(evidence.keyId)) return refuse();
      Object.assign(actor, {
        kind: "agent",
        machine: digest(identity),
        credentialId,
        executionId,
        keyId: evidence.keyId,
      });
    } else {
      if (
        credentialId !== undefined ||
        executionId !== undefined ||
        (refreshDigest !== undefined && !hex(refreshDigest))
      )
        return refuse();
      Object.assign(actor, { kind: "human", principal: identity, refreshDigest });
    }
    const stored = await this.#apply(
      {
        op: "issue",
        flow: flowDigest,
        flowDigest,
        handle: hashSecret(handle),
        familyId: randomBytes(16).toString("hex"),
        expiresAt,
        ...facts,
        ...actor,
      },
      signal,
    );
    return Object.freeze({ ...family(this.#scope.issuer, stored), handle });
  }
  async verify(input: Execution & { handle: string }, signal: AbortSignal) {
    checkCancellation(signal);
    const { credentialId, executionId } = input;
    if (
      (credentialId !== undefined || executionId !== undefined) &&
      (!identifier(credentialId) || !identifier(executionId))
    )
      return refuse();
    return family(
      this.#scope.issuer,
      await this.#apply(
        { op: "verify", handle: hashSecret(input.handle), credentialId, executionId },
        signal,
      ),
    );
  }
  async reserve(handle: string, signal: AbortSignal) {
    checkCancellation(signal);
    const attempt = secret();
    const row = await this.#apply(
      { op: "reserve", handle: hashSecret(handle), attempt: hashSecret(attempt) },
      signal,
    );
    return Object.freeze({ ...family(this.#scope.issuer, row), attempt });
  }
  async finish(input: Refresh, signal: AbortSignal) {
    checkCancellation(signal);
    const facts = checkEvidence(this.#scope, input.evidence, "refresh");
    if (!hex(input.refreshDigest)) return refuse();
    return family(
      this.#scope.issuer,
      await this.#apply(
        {
          op: "finish",
          handle: hashSecret(input.handle),
          attempt: hashSecret(input.attempt),
          principal: encodeIdentity(this.#scope.issuer, input.evidence.subject),
          ...facts,
          refreshDigest: input.refreshDigest,
        },
        signal,
      ),
    );
  }
  async bind(input: Owner & Machine, signal: AbortSignal) {
    return this.#register(input, undefined, signal);
  }
  async rotate(input: Owner & Machine & { previousId: string }, signal: AbortSignal) {
    checkCancellation(signal);
    if (!identifier(input.previousId) || input.previousId === input.credentialId) return invalid();
    return this.#register(input, input.previousId, signal);
  }
  async #register(input: Owner & Machine, previousId: string | undefined, signal: AbortSignal) {
    checkCancellation(signal);
    const { registration, credentialId, agentId } = input;
    if (
      !identifier(credentialId) ||
      !identifier(agentId) ||
      registration?.kind !== "machine" ||
      !exactIssuer(registration.issuer) ||
      !subject(registration.subject) ||
      !Array.isArray(registration.keyIds) ||
      registration.keyIds.length !== 1 ||
      !identifier(registration.keyIds[0])
    )
      return invalid();
    if (registration.issuer !== this.#scope.issuer) return refuse();
    return receipt(
      await this.#apply(
        {
          ...management(input),
          op: previousId ? "rotate" : "bind",
          previousId,
          credentialId,
          agentId,
          machine: digest(encodeIdentity(this.#scope.issuer, registration.subject)),
          keyId: registration.keyIds[0],
        },
        signal,
      ),
    );
  }
  async revoke(input: Revoke, signal: AbortSignal) {
    checkCancellation(signal);
    const { targetType, targetId } = input;
    let target = targetId;
    switch (targetType) {
      case "product":
        if (targetId !== "*") return invalid();
        break;
      case "human":
        if (!subject(targetId)) return invalid();
        target = encodeIdentity(this.#scope.issuer, targetId);
        break;
      case "client":
        if (!validClientId(targetId)) return invalid();
        break;
      case "agent":
      case "family":
      case "credential":
      case "execution":
        if (!identifier(targetId)) return invalid();
        break;
      default:
        return invalid();
    }
    return receipt(
      await this.#apply(
        { ...management(input), op: "revoke", targetType, targetId: target },
        signal,
      ),
    );
  }
}
