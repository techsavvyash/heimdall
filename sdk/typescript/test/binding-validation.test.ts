import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import type { Pool } from "pg";
import { expect, it } from "vitest";
import { PostgresBindings, type BindingScope } from "../src/internal/binding.js";
import { HeimdallError } from "../src/internal/errors.js";
import { encodeIdentity } from "../src/internal/identity-encoding.js";

type ProviderEvidence = Parameters<PostgresBindings["issue"]>[0]["evidence"];
type Case = {
  name: string;
  op?: "machine" | "refresh" | "verify";
  dispatch?: string;
  error?: string;
  cancelled?: boolean;
  secret?: string;
  scopeIssuer?: string;
  storedIssuer?: string;
  evidence?: Partial<ProviderEvidence>;
};
const fixture = JSON.parse(
  readFileSync(
    new URL("../../../contracts/fixtures/binding-validation.json", import.meta.url),
    "utf8",
  ),
) as { scope: BindingScope; subject: string; secret: string; cases: Case[] };
const digest = createHash("sha256").update(Buffer.from(fixture.secret, "base64url")).digest("hex");

it.each(fixture.cases)("$name", async (item) => {
  const scope = { ...fixture.scope, issuer: item.scopeIssuer ?? fixture.scope.issuer };
  const machine = item.op === "machine";
  const execution = { credentialId: "slot", executionId: "execution" };
  const evidence: ProviderEvidence = {
    kind: machine ? "machine" : "human",
    source: machine
      ? "machine_assertion"
      : item.op === "refresh"
        ? "refresh"
        : "authorization_code",
    issuer: fixture.scope.issuer,
    subject: fixture.subject,
    clientId: machine ? fixture.subject : fixture.scope.clientId,
    audience: [fixture.scope.audience],
    expiresAt: Date.now() + 60_000,
    active: true,
    proofId: "a".repeat(64),
    flowDigest: item.op === "refresh" ? "" : digest,
    ...(machine ? { keyId: "key-a" } : {}),
    ...item.evidence,
  };
  const family = {
    familyId: "5737f21645db49e4a7bcaf3d11931e9f",
    kind: machine ? "agent" : "human",
    principal: machine
      ? "agent"
      : encodeIdentity(item.storedIssuer ?? scope.issuer, fixture.subject),
    issuedAt: 1,
    expiresAt: 2,
    revision: 1,
    ...(machine ? execution : {}),
  };
  const projections: Record<string, unknown>[] = [];
  const query = async (_sql: string, args?: string[]) => {
    if (args) projections.push(JSON.parse(args[0]!) as Record<string, unknown>);
    return { rows: [{ result: family }] };
  };
  const connection = Object.assign(new EventEmitter(), { query, release: () => undefined });
  let connects = 0;
  const pool = {
    connect: async () => {
      connects++;
      return connection;
    },
  } as unknown as Pool;
  const signal = item.cancelled ? AbortSignal.abort() : new AbortController().signal;
  const secret = item.secret ?? fixture.secret;
  const run = () => {
    const bindings = new PostgresBindings(pool, scope);
    if (item.op === "verify") return bindings.verify({ handle: secret }, signal);
    if (item.op === "refresh")
      return bindings.finish(
        { handle: secret, attempt: secret, evidence, refreshDigest: "c".repeat(64) },
        signal,
      );
    return bindings.issue(
      { flow: secret, expiresAt: Date.now() + 120_000, evidence, ...(machine ? execution : {}) },
      signal,
    );
  };
  const result = await Promise.resolve()
    .then(run)
    .then(
      (value) => value.principal,
      (error: unknown) => (error instanceof HeimdallError ? error.code : Promise.reject(error)),
    );
  expect(result).toBe(item.error ?? family.principal);
  const expected = item.dispatch
    ? [
        {
          ...scope,
          version: 1,
          op: item.dispatch,
          ...(item.dispatch === "issue"
            ? { flow: digest, flowDigest: digest }
            : { handle: digest }),
          ...(machine ? { ...execution, keyId: "key-a" } : {}),
        },
      ]
    : [];
  expect(connects).toBe(expected.length);
  expect(projections).toMatchObject(expected);
  expect(JSON.stringify(projections)).not.toContain(fixture.secret);
});
