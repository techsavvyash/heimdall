import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { createBindingFixture } from "../issuer/binding-fixture.mjs";
import { withBinaries, withDatabase, withLab, worker } from "./lab.mjs";
const digest = (value) => createHash("sha256").update(value).digest("hex");
const flowHash = (flow) => digest(Buffer.from(flow, "base64url"));
const denied = "unauthenticated";
const actor = "operator";

// Hold the slot table so rotation owns the epoch lock before old-key
// issuance starts. Observe both waits at PostgreSQL before releasing either.
async function raceRotation(pool, rotate, issue) {
  const blocker = await pool.connect();
  const active = [];
  const waitForBlock = async (pid) => {
    const until = performance.now() + 2000;
    do {
      const { rows } = await blocker.query(
        `SELECT pid FROM pg_catalog.pg_stat_activity
        WHERE datname = current_database() AND $1=ANY(pg_catalog.pg_blocking_pids(pid))`,
        [pid],
      );
      if (rows.length === 1) return rows[0].pid;
      await delay(10);
    } while (performance.now() < until);
    throw new Error("Expected a competing transaction at the slot rotation barrier");
  };
  try {
    await blocker.query("BEGIN");
    const { rows } = await blocker.query("SELECT pg_backend_pid() AS pid");
    await blocker.query("LOCK TABLE heimdall_bindings.slots IN ACCESS EXCLUSIVE MODE");
    const rotation = rotate();
    active.push(rotation);
    rotation.catch(() => {});
    const owner = await waitForBlock(rows[0].pid);
    const issuance = issue();
    active.push(issuance);
    issuance.catch(() => {});
    await waitForBlock(owner);
  } finally {
    try {
      await blocker.query("ROLLBACK");
    } finally {
      blocker.release();
    }
    await Promise.all(active);
  }
  return active[0];
}

async function provePair({ stack, paths, fixture, pool, writer, reader }) {
  const name = writer + "-" + reader;
  const write = worker(writer, paths, stack.databaseURL);
  const read = worker(reader, paths, stack.databaseURL);
  assert.notEqual(write.pid, read.pid);
  const scope = {
    productId: "test-" + name,
    environment: "test-verification",
    issuer: fixture.issuer,
    audience: fixture.audience,
    clientId: fixture.web,
  };
  const native = { ...scope, clientId: fixture.native };
  const issue = (flow, login) => ({
    op: "issue",
    flow,
    evidence: login.evidence,
    expiresAt: Date.now() + 3600000,
    refreshDigest: digest(login.refreshToken),
  });
  const request = (op, fields) => ({ op, actor, operationId: randomUUID(), ...fields });
  const check = ({ handle, credentialId, executionId }) => ({
    op: "verify",
    handle,
    credentialId,
    executionId,
  });
  const begin = async (s = scope) => (await write.request(s, { op: "begin" })).flow;
  const login = async (user, s = scope) => {
    const flow = await begin(s);
    const proof = await fixture.login(user, s.clientId, flowHash(flow));
    const family = await write.request(s, issue(flow, proof));
    assert(family.familyId !== family.handle && family.kind === "human");
    return { proof, family };
  };
  const finish = (family, attempt, next) => ({
    op: "finish",
    handle: family.handle,
    attempt,
    evidence: next.evidence,
    refreshDigest: digest(next.refreshToken),
  });
  const verify = (family, expected, s = scope) => read.request(s, check(family), expected);
  try {
    const user = await fixture.human(name + "-human");
    const other = await fixture.human(name + "-other");
    const primary = await login(user);
    const sibling = await login(user, native);
    const unaffected = await login(other);
    // Hold issuer, subject, audience and client constant. Each deployment
    // still owns a separate login and a separate revocation namespace.
    const otherProduct = { ...scope, productId: scope.productId + "-other" };
    const otherEnvironment = { ...scope, environment: scope.environment + "-other" };
    const sameHumanOtherProduct = await login(user, otherProduct);
    const sameHumanOtherEnvironment = await login(user, otherEnvironment);
    const checkOtherDeployments = async () => {
      await verify(sameHumanOtherProduct.family, undefined, otherProduct);
      await verify(sameHumanOtherEnvironment.family, undefined, otherEnvironment);
      await verify(sameHumanOtherProduct.family, denied);
      await verify(sameHumanOtherEnvironment.family, denied);
    };
    await checkOtherDeployments();
    const live = await verify(primary.family);
    assert.equal(live.familyId, primary.family.familyId);
    assert.equal(live.revision, 1);
    await verify(primary.family, denied, native);
    for (const mismatch of [
      { productId: "another" },
      { environment: "another" },
      { audience: "another" },
      { issuer: "https://other.example.invalid" },
    ])
      await verify(primary.family, denied, { ...scope, ...mismatch });
    await verify({ handle: primary.proof.accessToken }, denied);
    await verify({ handle: primary.family.familyId }, denied);
    await read.request(scope, issue(await begin(), primary.proof), denied);
    const rejectFlow = await begin();
    const rejectProof = await fixture.login(user, fixture.web, flowHash(rejectFlow));
    for (const change of [
      { active: false },
      { kind: "machine" },
      { issuer: "https://other.example.invalid" },
      { clientId: fixture.native },
      { audience: ["another"] },
      { source: "bearer" },
    ]) {
      const altered = {
        ...issue(rejectFlow, rejectProof),
        evidence: { ...rejectProof.evidence, ...change },
      };
      await read.request(scope, altered, denied);
    }

    const control = await read.request(scope, issue(rejectFlow, rejectProof));
    await verify(control);
    const reserve = { op: "reserve", handle: primary.family.handle };
    const { attempt } = await read.request(scope, reserve);
    await write.request(scope, reserve, "unavailable");
    const refreshed = await fixture.refresh(primary.proof);
    await write.request(
      scope,
      finish(primary.family, attempt, {
        ...refreshed,
        evidence: { ...refreshed.evidence, proofId: digest(unaffected.proof.refreshToken) },
      }),
      denied,
    );
    const completed = await write.request(scope, finish(primary.family, attempt, refreshed));
    assert.equal(completed.revision, 2);
    assert.equal(completed.expiresAt, primary.family.expiresAt);
    await write.request(scope, finish(primary.family, attempt, refreshed), denied);
    assert.equal((await verify(primary.family)).revision, 2);

    // Force a successful upstream reply to remain in flight while another
    // process commits the local cutoff. No cleanup, sleep or polling in between.
    const pending = await read.request(scope, reserve);
    const held = await fixture.refresh(refreshed);
    const command = request("revoke", { targetType: "family", targetId: primary.family.familyId });
    const cutoff = await write.request(scope, command);
    assert.equal(cutoff.replayed, false);
    await verify(primary.family, denied);
    await read.request(scope, finish(primary.family, pending.attempt, held), denied);
    assert.equal((await fixture.introspect(held.accessToken)).active, true);
    await read.request(scope, issue(await begin(), held), denied);
    await verify({ handle: held.accessToken }, denied);
    await verify(sibling.family, undefined, native);
    await verify(unaffected.family);
    assert.deepEqual(await read.request(scope, command), {
      revision: cutoff.revision,
      replayed: true,
    });
    await read.request(scope, { ...command, targetId: unaffected.family.familyId }, "conflict");
    const receipt = await pool.query(
      "SELECT count(*)::int AS n FROM heimdall_bindings.receipts WHERE operation_id=$1",
      [command.operationId],
    );
    assert.equal(receipt.rows[0].n, 1);
    const persisted = await pool.query(
      "SELECT revision::int AS revision, refresh_digest FROM heimdall_bindings.families WHERE family_id=$1",
      [primary.family.familyId],
    );
    assert.equal(persisted.rows[0].revision, 2);
    assert(
      persisted.rows[0].refresh_digest === digest(refreshed.refreshToken),
      "Revoked refresh was stored",
    );

    const blocked = request("revoke", { targetType: "client", targetId: fixture.web });
    await pool.query(
      "CREATE TRIGGER reject_receipt BEFORE INSERT ON heimdall_bindings.receipts FOR EACH ROW EXECUTE FUNCTION heimdall_bindings.fail_receipt()",
    );
    try {
      await write.request(scope, blocked, "audit_unavailable");
      await verify(unaffected.family);
    } finally {
      await pool.query("DROP TRIGGER reject_receipt ON heimdall_bindings.receipts");
    }
    // An unresponsive primary can hold row and relation locks after a
    // client disconnect. Require server-side deadlines in both workers.
    const blocker = await pool.connect();
    try {
      await blocker.query("BEGIN");
      await blocker.query(
        "LOCK TABLE heimdall_bindings.epochs, heimdall_bindings.families IN ACCESS EXCLUSIVE MODE",
      );
      await Promise.all([
        write.request(scope, blocked, "unavailable"),
        verify(unaffected.family, "unavailable"),
      ]);
      const waiting = await blocker.query(`SELECT count(*)::integer AS n FROM pg_catalog.pg_locks
        WHERE NOT granted AND relation IN ('heimdall_bindings.epochs'::regclass,'heimdall_bindings.families'::regclass)`);
      assert.equal(
        waiting.rows[0].n,
        0,
        "A worker retained a blocked statement after reporting failure",
      );
    } finally {
      try {
        await blocker.query("ROLLBACK");
      } finally {
        blocker.release();
      }
    }
    await verify(unaffected.family);
    const inFlight = await begin();
    const delayedLogin = await fixture.login(other, fixture.web, flowHash(inFlight));
    const clientCutoff = await write.request(scope, blocked);
    await verify(unaffected.family, denied);
    await read.request(scope, issue(inFlight, delayedLogin), denied);
    await read.request(scope, issue(await begin(), delayedLogin), denied);
    await verify(sibling.family, undefined, native);
    const fresh = await login(user);
    const alternate = await login(other);
    assert.deepEqual(await read.request(scope, blocked), {
      revision: clientCutoff.revision,
      replayed: true,
    });
    await verify(fresh.family);
    await write.request(scope, request("revoke", { targetType: "human", targetId: user.subject }));
    await verify(fresh.family, denied);
    await verify(sibling.family, denied, native);
    await checkOtherDeployments();
    await verify(alternate.family);
    await pool.query(
      "ALTER FUNCTION heimdall_bindings.apply(jsonb) RENAME TO temporarily_unavailable",
    );
    try {
      await verify(alternate.family, "unavailable");
    } finally {
      await pool.query(
        "ALTER FUNCTION heimdall_bindings.temporarily_unavailable(jsonb) RENAME TO apply",
      );
    }
    await verify(alternate.family);

    const agentId = "test-runner";
    const registration = (slot) => ({
      kind: "machine",
      issuer: fixture.issuer,
      subject: slot.subject,
      keyIds: [slot.keyId],
    });
    const bind = (slot, credentialId) =>
      request("bind", { agentId, credentialId, registration: registration(slot) });
    const keyA = await fixture.machine(name + "-one");
    const keyB = await fixture.machine(name + "-two");
    const keyC = await fixture.machine(name + "-rotated");
    const a = bind(keyA, "slot-a"),
      b = bind(keyB, "slot-b");
    await write.request(
      scope,
      { ...a, registration: { ...a.registration, keyIds: [keyA.keyId, keyB.keyId] } },
      "invalid_argument",
    );
    await write.request(
      scope,
      { ...a, registration: { ...a.registration, kind: "human" } },
      "invalid_argument",
    );
    await write.request(scope, a);
    await write.request(scope, b);
    await write.request(scope, bind(keyA, "alias"), "conflict");
    const prepare = async (key, credentialId, executionId = randomUUID()) => {
      const { flow } = await write.request(scope, { op: "begin", credentialId, executionId });
      const minted = await fixture.mint(key, flowHash(flow));
      const order = {
        op: "issue",
        flow,
        credentialId,
        executionId,
        evidence: minted.evidence,
        expiresAt: Date.now() + 600000,
      };
      return { minted, order };
    };
    const make = async (key, credentialId, expected, executionId) => {
      const { minted, order } = await prepare(key, credentialId, executionId);
      const family = await write.request(scope, order, expected);
      return { minted, family, order };
    };
    await make(keyA, "slot-b", denied);
    const first = await make(keyA, "slot-a");
    const second = await make(keyB, "slot-b");
    const duplicate = await make(keyA, "slot-a", "conflict", first.family.executionId);
    await read.request(scope, duplicate.order, denied);
    const wrongKey = await fixture.extraKey(keyA);
    await make(wrongKey, "slot-a", denied);
    await fixture.deleteKey(wrongKey);
    const pinned = await write.request(scope, {
      op: "begin",
      credentialId: "slot-b",
      executionId: randomUUID(),
    });
    const pinnedToken = await fixture.mint(keyB, flowHash(pinned.flow));
    await read.request(
      scope,
      {
        ...second.order,
        flow: pinned.flow,
        executionId: randomUUID(),
        evidence: pinnedToken.evidence,
      },
      denied,
    );
    assert.equal((await verify(first.family)).principal, agentId);
    assert.equal((await verify(second.family)).principal, agentId);
    await verify({ ...first.family, credentialId: "slot-b" }, denied);
    await verify({ ...first.family, executionId: second.family.executionId }, denied);
    await verify({ handle: first.family.handle }, denied);
    await verify({ handle: first.minted.accessToken }, denied);
    await read.request(
      scope,
      { ...first.order, flow: await begin(), executionId: randomUUID() },
      denied,
    );
    await write.request(scope, request("revoke", { targetType: "credential", targetId: "slot-a" }));
    await verify(first.family, denied);
    await verify(second.family);
    await make(keyA, "slot-a", denied);
    await fixture.deleteKey(keyA);
    assert.equal((await fixture.introspect(first.minted.accessToken)).active, true);
    await verify(first.family, denied);
    const rotation = { ...bind(keyC, "slot-c"), op: "rotate", previousId: "slot-b" };
    await write.request(scope, { ...rotation, agentId: "other" }, "conflict");
    await verify(second.family);
    await pool.query(
      "CREATE TRIGGER reject_receipt BEFORE INSERT ON heimdall_bindings.receipts FOR EACH ROW EXECUTE FUNCTION heimdall_bindings.fail_receipt()",
    );
    try {
      await write.request(scope, rotation, "audit_unavailable");
      await verify(second.family);
      await make(keyC, "slot-c", denied);
    } finally {
      await pool.query("DROP TRIGGER reject_receipt ON heimdall_bindings.receipts");
    }
    const late = await prepare(keyB, "slot-b");
    const rotatedReceipt = await raceRotation(
      pool,
      () => write.request(scope, rotation),
      () => read.request(scope, late.order, denied),
    );
    assert.deepEqual(await read.request(scope, rotation), {
      revision: rotatedReceipt.revision,
      replayed: true,
    });
    await verify(second.family, denied);
    await make(keyB, "slot-b", denied);
    const rotated = await make(keyC, "slot-c");
    const parallel = await make(keyC, "slot-c");
    assert.equal((await verify(rotated.family)).principal, agentId);
    await write.request(
      scope,
      request("revoke", { targetType: "execution", targetId: rotated.family.executionId }),
    );
    await verify(rotated.family, denied);
    await verify(parallel.family);
    const early = await prepare(keyC, "slot-c");
    const stop = request("revoke", { targetType: "execution", targetId: early.order.executionId });
    const stopped = await write.request(scope, stop);
    await read.request(scope, early.order, denied);
    await make(keyC, "slot-c", denied, early.order.executionId);
    assert.deepEqual(await read.request(scope, stop), {
      revision: stopped.revision,
      replayed: true,
    });
    await verify(parallel.family);
    await write.request(scope, request("revoke", { targetType: "agent", targetId: agentId }));
    await verify(parallel.family, denied);
    await verify(alternate.family);
    await write.request(scope, request("revoke", { targetType: "product", targetId: "*" }));
    await verify(alternate.family, denied);
    await checkOtherDeployments();
    return {
      writer,
      reader,
      freshLogin: true,
      heldRefreshDiscarded: true,
      siblingSurvived: true,
      scopeIsolation: true,
      siblingDeploymentsSurvived: true,
      receiptRollback: true,
      staleFlowRefused: true,
      clientReplayPreservedFreshLogin: true,
      sameSubjectOtherKeyRefused: true,
      executionReplayRefused: true,
      credentialIsolation: true,
      executionIsolation: true,
      rotation: true,
      rotationRace: true,
      rotationRollback: true,
      pendingExecutionRevoked: true,
      unboundRefused: true,
      outageClosed: true,
      blockedStatementsReleased: true,
    };
  } finally {
    await Promise.all([write.close(), read.close()]);
  }
}

async function prove(stack, paths, languages) {
  const fixture = await createBindingFixture(stack);
  return withDatabase(stack.databaseURL, async (pool) => {
    const sql = await readFile(
      new URL("../../contracts/persistence/bindings/0001.sql", import.meta.url),
      "utf8",
    );
    assert.equal(
      digest(sql),
      "76fa6c7e94c1969b614e308cab42c7d2c0e82e8983472a3a57f4af016fa04789",
      "Unexpected binding schema. Use a new numbered migration",
    );
    await pool.query(sql);
    const connection = await pool.connect();
    try {
      for (const mode of ["READ ONLY", "ISOLATION LEVEL REPEATABLE READ"]) {
        await connection.query("BEGIN " + mode);
        try {
          const guard = await connection.query(
            "SELECT heimdall_bindings.apply($1::jsonb) AS result",
            [JSON.stringify({ version: 1, op: "verify" })],
          );
          assert.equal(guard.rows[0].result.code, "unavailable");
        } finally {
          await connection.query("ROLLBACK");
        }
      }
    } finally {
      connection.release();
    }
    await pool.query(`CREATE FUNCTION heimdall_bindings.fail_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
       BEGIN RAISE EXCEPTION 'Simulated receipt outage'; END $$`);
    const pairs = [];
    for (const writer of languages)
      for (const reader of languages) {
        pairs.push(await provePair({ stack, paths, fixture, pool, writer, reader }));
        console.log("Verified " + writer + " -> " + reader);
      }
    return { schemaDigest: digest(sql), pairs };
  });
}

const args = process.argv.slice(2);
assert(args.length === 0 || (["--process", "--typescript"].includes(args[0]) && args.length === 1));
const processMode = args[0] === "--process";
const languages = args[0] === "--typescript" ? ["ts"] : ["ts", "go"];
try {
  const bindingProof = await withBinaries(processMode, languages, (paths) =>
    withLab(processMode, (stack) => prove(stack, paths, languages)),
  );
  console.log(JSON.stringify({ bindingProof }));
} catch (error) {
  if (!processMode) throw error;
  console.error(
    "Binding qualification failed",
    error instanceof assert.AssertionError
      ? error.message.split("\n")[0].slice(0, 100)
      : "runtime error",
  );
  process.exitCode = 1;
}
