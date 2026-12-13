import { readFileSync } from "node:fs";
import { Pool } from "pg";
import { expect, test, vi } from "vitest";
import { encodeIdentity } from "../src/internal/identity-encoding.js";
import { DirectoryEnrollmentCall } from "../src/internal/postgres/directory-enrollment-admission.js";
import { IdentityRecords } from "../src/internal/postgres/identity.js";
import { OperationRecords } from "../src/internal/postgres/operations.js";
import { transaction } from "../src/internal/postgres/query.js";
import { lockRetentionAdmission } from "../src/internal/postgres/readiness.js";
import {
  createDirectoryCleanup,
  createDirectoryReactivation,
  createDirectoryReactivationRelease,
} from "../src/postgres.js";

const read = (name: string) =>
  JSON.parse(
    readFileSync(new URL(`../../../contracts/fixtures/${name}.json`, import.meta.url), "utf8"),
  );
const fixture = read("directory-enrollment-admission-v1") as {
  organizationId: string;
  roles: string[];
  cleanupWithPendingEnrollment: string;
  cases: {
    id: string;
    prepared: boolean;
    pause: "before-record" | "before-journal";
    kind: "add_member" | "assign_roles";
  }[];
};
const { binding, createIntent, allocation } = read("operation-journal");
const expectConflict = (action: Promise<unknown>) =>
  expect(action).rejects.toMatchObject({ code: "conflict" });

// Suspend between the actual committed storage operations. This is deterministic
// and requires no mock of the SQL locks, CAS, deactivation or release.
test.skipIf(!process.env.HEIMDALL_TEST_DIRECTORY_DB)(
  "stale directory approval cannot reserve a workspace after a newer release",
  async () => {
    const pool = new Pool({ connectionString: process.env.HEIMDALL_TEST_DIRECTORY_DB });
    const productId = "directory-admission-ts";
    const { environment } = binding;
    const { organizationId, roles } = fixture;
    const { issuer, subject: actor } = createIntent.actor;
    const signal = AbortSignal.timeout(18_000);
    const options = { productId, environment, issuer, organizationId, token: "viewer" };
    const cleanup = createDirectoryCleanup(pool, options);
    const prepare = createDirectoryReactivation(pool, options);
    const release = createDirectoryReactivationRelease(pool, options);
    const identities = IdentityRecords.retainedRecords(pool, productId, environment);
    const operations = OperationRecords.forRetainedRuntime(pool, { ...binding, productId }, []);
    vi.stubGlobal("fetch", async (url: string) => {
      const subject = new URL(url).pathname.split("/").at(-1);
      return url.includes("/scim/")
        ? Response.json({ id: subject, active: true, externalId: subject })
        : Response.json({
            user: {
              userId: subject,
              details: { resourceOwner: organizationId },
              state: "USER_STATE_ACTIVE",
              human: {},
            },
          });
    });
    async function cutover(subject: string) {
      await identities.recordDirectoryDeactivation(
        issuer,
        subject,
        organizationId,
        "inactive",
        1,
        signal,
      );
      const [item] = await cleanup.pending(null, 1, signal);
      expect(item?.subject).toBe(subject);
      await cleanup.complete(subject, item!.revision, signal);
      await prepare(subject, item!.revision, signal);
      return item!.revision;
    }
    try {
      for (const { id, prepared, pause, kind } of fixture.cases) {
        const workspaceId = id;
        const subject = id;
        const ruleId = "employee";
        const { rows } = await pool.query<{ revision: string }>(
          `INSERT INTO heimdall_managed.workspaces(product_id,environment,workspace_id,name,lifecycle,mutation_blocked,created_at,updated_at)
           VALUES($1,$2,$3,'Existing','active',false,100,100) RETURNING revision::text`,
          [productId, environment, workspaceId],
        );
        const workspaceRevision = rows[0]!.revision;
        const revision = prepared ? await cutover(subject) : "0";
        const actorKey = encodeIdentity(issuer, actor);
        const approval = {
          productId,
          environment,
          issuer,
          organizationId,
          subject,
          workspaceId,
          ruleId,
          revision,
          actorKey,
          kind,
          roles,
          key: id,
          plan: JSON.stringify(
            kind === "assign_roles" ? [actorKey, roles, []] : [actorKey, ...roles],
          ),
        };
        const first = await DirectoryEnrollmentCall.capture(pool, approval, signal);
        const record = (call: DirectoryEnrollmentCall) =>
          transaction(
            pool,
            async (tx) => {
              await lockRetentionAdmission(tx);
              await call.record(tx);
            },
            signal,
          );
        if (pause === "before-journal") await record(first);

        const newerRevision = await cutover(subject);
        expect(newerRevision).not.toBe(revision);
        await release({ subject, revision: newerRevision, enrollments: [] }, signal);
        expect(await identities.isIdentityDenied(issuer, subject, signal)).toBe(false);
        if (pause === "before-record") await expectConflict(record(first));
        const begin = (call: DirectoryEnrollmentCall, key: string, operationId: string) =>
          operations.beginMembership(
            JSON.stringify({
              ...createIntent,
              productId,
              kind,
              workspaceId,
              name: "",
              target: { issuer, subject },
              roles,
            }),
            key,
            { ...allocation, workspaceId, operationId, eventId: operationId },
            workspaceRevision,
            signal,
            false,
            call,
          );
        await expectConflict(begin(first, approval.key, id));
        expect(
          (
            await pool.query(
              `SELECT w.revision::text,w.mutation_blocked AS blocked,
             (SELECT count(*)::int FROM heimdall_managed.operations WHERE product_id=$1 AND environment=$2 AND workspace_id=$3) AS operations,
             (SELECT count(*)::int FROM heimdall.audit_events WHERE product_id=$1 AND environment=$2 AND event_id=$3) AS events
           FROM heimdall_managed.workspaces w WHERE product_id=$1 AND environment=$2 AND workspace_id=$3`,
              [productId, environment, workspaceId],
            )
          ).rows,
        ).toEqual([{ revision: workspaceRevision, blocked: false, operations: 0, events: 0 }]);
        const fresh = await DirectoryEnrollmentCall.capture(
          pool,
          {
            ...approval,
            revision: "0",
            key: id + "-fresh",
            ruleId: "approved-fresh",
          },
          signal,
        );
        await expectConflict(begin(fresh, id + "-fresh", id + "-fresh"));
        await record(fresh);
        const pending = await begin(fresh, id + "-fresh", id + "-fresh");
        expect(pending).toMatchObject({ state: "pending", generation: 1, dispatchCount: 0 });
        await expect(begin(fresh, id + "-fresh", id + "-retry")).resolves.toEqual(pending);

        // The other ordering matters too. An unresolved journal has already
        // reserved this workspace, even before it can record a graph result.
        await identities.recordDirectoryDeactivation(
          issuer,
          subject,
          organizationId,
          "inactive",
          3,
          signal,
        );
        const [paused] = await cleanup.pending(null, 1, signal);
        expect(paused?.subject).toBe(subject);
        await expect(cleanup.complete(subject, paused!.revision, signal)).rejects.toMatchObject({
          code: fixture.cleanupWithPendingEnrollment,
        });
        await expectConflict(prepare(subject, paused!.revision, signal));
        expect(await identities.isIdentityDenied(issuer, subject, signal)).toBe(true);

        // A zero-dispatch operation may be cancelled safely. An uncertain one
        // keeps the existing managed recovery gate.
        const at = pending.updatedAt + 1;
        await operations.advance(
          pending.operationId,
          createIntent.actor,
          pending.generation,
          "cancel",
          {
            eventId: id + "-cancel",
            requestId: id + "-cancel",
            policyVersion: allocation.policyVersion,
            occurredAt: at,
            recordedAt: at,
            nextAttemptAt: at,
          },
          signal,
        );
        await cleanup.complete(subject, paused!.revision, signal);
        await prepare(subject, paused!.revision, signal);
        await release({ subject, revision: paused!.revision, enrollments: [] }, signal);
      }
    } finally {
      vi.unstubAllGlobals();
      await pool.end();
    }
  },
  20_000,
);
