import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { authenticate, counts } from "./callbacks.mjs";

async function observation(lab, sessionId) {
  const { rows } = await lab.sql.query(
    `SELECT family.revision::int AS revision, family.refresh_digest,
            (SELECT count(*)::int FROM heimdall_bindings.session_events
              WHERE scope=family.scope AND target=family.family_id AND event_type='refresh') AS rotations,
            EXISTS(SELECT 1 FROM heimdall_bindings.barriers
              WHERE scope=family.scope AND target=family.family_id AND kind='family') AS cut_off
       FROM heimdall_bindings.families family
      WHERE family.family_id=$1`,
    [sessionId],
  );
  assert.equal(rows.length, 1, "Expected a single durable session family");
  return rows[0];
}

async function cannotReturn(worker, credential) {
  await worker.call("authenticate", { actor: "revoked-device", credential }, "unauthenticated");
  await worker.call("refresh", { credential }, "unauthenticated");
}

export async function rotateAndLogout(lab, a, b, store, sessions, workspace, record) {
  const before = await counts(lab);
  const user = lab.users.operator;
  assert.equal(new Set(sessions.map(({ session }) => session.clientId)).size, sessions.length);
  assert.equal(new Set(sessions.map(({ session }) => session.sessionId)).size, sessions.length);
  const web = sessions.find(({ profile }) => profile === "browser").session;
  const devices = sessions.filter(({ profile }) => profile !== "browser");
  for (const { profile, session } of devices) {
    await store.save(profile, session.handle);
    assert((await store.read(profile)) === session.handle, "Opaque device handle did not persist");
  }
  for (const [i, { profile, session }] of devices.entries()) {
    const stored = { clientId: session.clientId, handle: await store.read(profile) };
    const prior = await observation(lab, session.sessionId);
    await authenticate(lab, a, stored, user);
    const refreshed = await b.call("refresh", { credential: stored });
    const next = await observation(lab, session.sessionId);
    assert(
      refreshed.sessionId === session.sessionId &&
        refreshed.clientId === stored.clientId &&
        refreshed.expiresAt === session.expiresAt &&
        next.refresh_digest !== prior.refresh_digest &&
        next.rotations === prior.rotations + 1 &&
        next.revision > prior.revision,
      "Refresh did not durably rotate provider material inside the original bounded family",
    );
    await store.save(profile, refreshed.handle);
    const current = { clientId: stored.clientId, handle: await store.read(profile) };
    await authenticate(lab, a, current, user);
    await authenticate(lab, b, web, user);
    const key = randomUUID();

    // A racing refresh may complete before the cutoff or be refused by it.
    // Only the SDK's unauthenticated category is allowed to lose this race.
    const [raced, revoked] = await Promise.all([
      a.call("refresh", { credential: current }).catch((error) => {
        if (error.code !== "ERR_ASSERTION" || error.actual !== "unauthenticated") throw error;
        return undefined;
      }),
      b.call("revoke", { actor: "operator", target: session.sessionId, key }),
    ]);
    assert.equal(revoked.status, "confirmed", "Logout did not commit a durable cutoff");
    await store.remove(profile);
    assert((await observation(lab, session.sessionId)).cut_off, "Logout barrier was not stored");
    const receipt = await lab.sql.query(
      `SELECT 1 FROM heimdall_bindings.receipts
        WHERE operation_id=$1 AND action='revoke' AND target_type='family' AND target_id=$2`,
      [key, session.sessionId],
    );
    assert.equal(receipt.rowCount, 1, "Logout lacks its committed audit receipt");
    await cannotReturn(a, stored);
    await cannotReturn(b, current);
    if (raced) await cannotReturn(b, raced);
    await authenticate(lab, a, web, user);
    assert.deepEqual(
      await a.call("can", { actor: "operator", workspace, permission: "invoice.read" }),
      {
        allowed: true,
      },
    );
    const sibling = devices[i + 1];
    if (sibling) {
      await authenticate(
        lab,
        a,
        {
          clientId: sibling.session.clientId,
          handle: await store.read(sibling.profile),
        },
        user,
      );
    }
    assert.deepEqual(
      await counts(lab),
      before,
      "Refresh or logout changed the number of issued families",
    );
    record?.(
      "I8",
      "rotate-refresh-and-logout",
      profile,
      "unauthenticated",
      ["old-family-cannot-return", "unrelated-client-usable"],
      { workspace, operationId: key, receiptIds: [key] },
    );
  }
}
