import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { Pool } from "pg";
import { expect, it, vi } from "vitest";
import { HeimdallError } from "../src/internal/errors.js";
import { encodeIdentity } from "../src/internal/identity-encoding.js";
import { createDirectoryReactivationRelease } from "../src/internal/postgres/directory-reactivation.js";
import {
  checkMembershipGenerationReadiness,
  readMembershipGeneration,
} from "../src/internal/postgres/membership-generations.js";
import { IdentityRecords } from "../src/internal/postgres/identity.js";
import { OperationRecords } from "../src/internal/postgres/operations.js";
import { managedGenerationChecksum } from "../src/internal/postgres/readiness.js";
import { WorkspaceRecords } from "../src/internal/postgres/workspaces.js";

const root = new URL("../../../contracts/", import.meta.url);
const read = (file: string) => readFileSync(new URL(file, root), "utf8");
const cases = JSON.parse(read("fixtures/membership-generations.json")) as {
  reads: {
    name: string;
    row: [boolean, string | null, boolean | null, string | null, boolean | null, boolean];
    expected: number | "unavailable";
  }[];
  lifecycle: { kind: string; owner: number; member: number; recover?: boolean }[];
};
const f = JSON.parse(read("fixtures/operation-journal.json"));
const productId = "generation-ts";
const environment = f.binding.environment as string;
const workspaceId = "lifetime";
const owner = f.createIntent.actor as { issuer: string; subject: string };
const member = { ...owner, subject: "member" };
const ownerPrincipal = encodeIdentity(owner.issuer, owner.subject);
const memberPrincipal = encodeIdentity(member.issuer, member.subject);
const scope = { productId, environment, workspaceId, principal: ownerPrincipal };

it("pins the managed generation SQL bytes", () => {
  const digest = createHash("sha256").update(read("persistence/managed/0004.sql")).digest("hex");
  expect(digest).toBe(managedGenerationChecksum);
});

it.each(cases.reads)("reads $name", async ({ row, expected }) => {
  const [ready, lifecycle, mutation_blocked, generation, active, denied] = row;
  const client = Object.assign(new EventEmitter(), {
    query: () => ({ rows: [{ ready, lifecycle, mutation_blocked, generation, active, denied }] }),
    release: () => undefined,
  });
  const pool = { connect: async () => client } as unknown as Pool;
  const result = await readMembershipGeneration(pool, scope).catch((error: unknown) => {
    if (!(error instanceof HeimdallError)) throw error;
    return error.code;
  });
  expect(result).toBe(expected);
});

it("validates scope and cancellation before acquiring a connection", async () => {
  const pool = new Pool();
  try {
    await expect(
      readMembershipGeneration(pool, { ...scope, workspaceId: "invalid\n" }),
    ).rejects.toThrow("invalid_argument");
    await expect(
      readMembershipGeneration(pool, { ...scope, principal: "user:invalid" }),
    ).rejects.toThrow("invalid_argument");
    await expect(readMembershipGeneration(pool, scope, AbortSignal.abort())).rejects.toThrow(
      "cancelled",
    );
  } finally {
    await pool.end();
  }
});

it.skipIf(!process.env.HEIMDALL_TEST_MEMBERSHIP_GENERATION_DATABASE_URL)(
  "preserves membership lifetimes through managed transitions",
  async () => {
    const pool = new Pool({
      connectionString: process.env.HEIMDALL_TEST_MEMBERSHIP_GENERATION_DATABASE_URL,
    });
    try {
      await checkMembershipGenerationReadiness(pool);
      const workspaces = WorkspaceRecords.forRetainedRuntime(pool, productId, environment);
      const operations = OperationRecords.forRetainedRuntime(pool, { ...f.binding, productId }, []);
      const identities = IdentityRecords.retainedRecords(pool, productId, environment);
      const organizationId = "generation-directory";
      const ruleId = "rule";
      const signal = new AbortController().signal;
      vi.stubGlobal("fetch", async (input: string) =>
        Response.json(
          new URL(input).pathname.startsWith("/v2/users/")
            ? {
                user: {
                  userId: member.subject,
                  details: { resourceOwner: organizationId },
                  state: "USER_STATE_ACTIVE",
                  human: {},
                },
              }
            : { id: member.subject, externalId: "directory-reference", active: true },
        ),
      );
      const release = createDirectoryReactivationRelease(pool, {
        productId,
        environment,
        issuer: member.issuer,
        organizationId,
        token: "fixture-token",
      });
      const read = (principal: string) => readMembershipGeneration(pool, { ...scope, principal });
      let revision = "";
      let completedOperation = "";
      for (const [index, step] of cases.lifecycle.entries()) {
        const now = 100 + index * 10;
        if (step.kind === "deny") {
          await identities.recordDirectoryDeactivation(
            member.issuer,
            member.subject,
            organizationId,
            "inactive",
            now,
            signal,
          );
          const { rows } = await pool.query<{ revision: string }>(
            `UPDATE heimdall_directory.deactivations SET completed=true,reactivation_started_at=$5
 WHERE (product_id,environment,issuer,subject)=($1,$2,$3,$4) RETURNING revision::text`,
            [productId, environment, member.issuer, member.subject, now + 1],
          );
          assert.ok(rows[0]);
          revision = rows[0].revision;
        } else if (step.kind === "release" || step.kind === "release_approved") {
          const enrollments = [];
          if (step.kind === "release_approved") {
            await pool.query(
              `INSERT INTO heimdall_directory.enrollments
 (product_id,environment,issuer,organization_id,subject,workspace_id,rule_id,plan,reactivation_revision,operation_id)
 VALUES($1,$2,$3,$4,$5,$6,$7,'[]'::jsonb,$8,$9)`,
              [
                productId,
                environment,
                member.issuer,
                organizationId,
                member.subject,
                workspaceId,
                ruleId,
                revision,
                completedOperation,
              ],
            );
            enrollments.push({ workspaceId, ruleId });
          }
          await release({ subject: member.subject, revision, enrollments }, signal);
        } else {
          const creating = step.kind === "create_workspace";
          const operationId = "generation-" + index;
          const allocation = {
            workspaceId,
            operationId,
            eventId: operationId,
            requestId: "generation",
            policyVersion: "policy",
            occurredAt: now,
            recordedAt: now,
          };
          const intent = JSON.stringify({
            ...f.createIntent,
            productId,
            workspaceId: creating ? "" : workspaceId,
            name: creating ? f.createIntent.name : "",
            target: creating || step.kind === "retire_workspace" ? owner : member,
            kind: step.kind,
          });
          const start = async () => {
            if (creating) return operations.create(intent, operationId, allocation);
            const workspace = await workspaces.get(workspaceId);
            if (!workspace) throw new Error("missing fixture workspace");
            return operations.beginMembership(intent, operationId, allocation, workspace.revision);
          };
          let op = await start();
          await assert.rejects(read(ownerPrincipal), { message: "unavailable" });
          const transitions = step.recover
            ? ["dispatch", "uncertain", "recover", "confirm", "complete"]
            : ["dispatch", "confirm", "complete"];
          for (const [i, transition] of transitions.entries()) {
            const at = now + 1 + i;
            op = await operations.advance(op.operationId, owner, op.generation, transition, {
              eventId: operationId + "-" + transition,
              requestId: "generation",
              policyVersion: "policy",
              occurredAt: at,
              recordedAt: at,
              nextAttemptAt: at,
              ...(transition === "recover" ? { recoveryOperator: "recovery" } : {}),
            });
          }
          assert.deepEqual(await start(), op);
          completedOperation = op.operationId;
        }
        expect({ kind: step.kind, generation: await read(ownerPrincipal) }).toEqual({
          kind: step.kind,
          generation: step.owner,
        });
        expect({ kind: step.kind, generation: await read(memberPrincipal) }).toEqual({
          kind: step.kind,
          generation: step.member,
        });
        expect(await readMembershipGeneration(pool, { ...scope, productId: "other" })).toBe(0);
        expect(await readMembershipGeneration(pool, { ...scope, environment: "other" })).toBe(0);
      }
    } finally {
      vi.unstubAllGlobals();
      await pool.end();
    }
  },
  30_000,
);
