import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { digest, withIssuerPort } from "./issuer.mjs";
import { withLab, worker } from "./lab.mjs";
import { verifyProviderCleanup } from "./cleanup.mjs";
import { exactDeadlines } from "./deadlines.mjs";
import { evidence } from "../acceptance/evidence.mjs";

const evidencePath = process.env.HEIMDALL_SESSIONS_EVIDENCE;
const observations = evidencePath ? evidence() : undefined;

const { deployment: fixture, clients } = JSON.parse(
  await readFile(
    new URL("../../contracts/fixtures/sessions/runtime-v1.json", import.meta.url),
    "utf8",
  ),
);
const principal = (issuer, subject) =>
  "user:" + Buffer.from(JSON.stringify([issuer, subject])).toString("base64url");
const operator = { principal: "operator" };

async function pair(lab, issuer, writer, reader) {
  const deployment = { ...fixture, environment: `pair-${writer}-${reader}` };
  const first = worker(lab.commands[writer], lab.dbURL, issuer.address);
  const second = worker(lab.commands[reader], lab.dbURL, issuer.address);
  const send = (peer, op, fields = {}) => peer.call({ deployment, op, ...fields });
  async function value(peer, op, fields) {
    const response = await send(peer, op, fields);
    assert.equal(response.error, undefined, `${writer}/${reader} ${op} refused`);
    assert.ok(response.ok, `${op} omitted a result`);
    return response.ok;
  }
  async function refuse(peer, op, fields, code) {
    const response = await send(peer, op, fields);
    assert.equal(response.error, code, `${writer}/${reader} ${op} did not return ${code}`);
  }
  const scoped = (clientId, overrides = {}) => ({ ...deployment, clientId, ...overrides });
  const actor = { principal: principal(deployment.issuer, "mira") };
  const stranger = { principal: principal(deployment.issuer, "someone-else") };
  async function prepare(peer, clientId, subject, options = {}) {
    const targetDeployment = options.deployment ?? deployment;
    const execution = options.execution;
    const { flow } = options.flow
      ? { flow: options.flow }
      : await value(peer, "begin", { deployment: targetDeployment, clientId, execution });
    const { live, tokens } = issuer.issue(
      { ...targetDeployment, clientId },
      subject,
      execution ? "machine" : "human",
      options.accessLifetimeMs,
    );
    const issue = {
      flow,
      tokens,
      workspaceId: options.workspaceId,
      deviceLabel: options.label,
      authenticatedAt: execution ? undefined : (options.authenticatedAt ?? Date.now() - 5000),
      enterpriseEvidence: options.enterpriseEvidence,
      execution,
      ...execution,
      evidence: {
        ...live,
        kind: execution ? "machine" : "human",
        source: execution ? "machine_assertion" : "authorization_code",
        proofId: digest(tokens.accessToken),
        flowDigest: digest(Buffer.from(flow, "base64url")),
        keyId: options.keyId,
      },
    };
    return { deployment: targetDeployment, clientId, issue };
  }
  async function issue(peer, clientId, subject, options) {
    const request = await prepare(peer, clientId, subject, options);
    const done = await value(peer, "issue", request);
    return {
      request,
      handle: done.handle,
      familyId: done.familyId,
      use: { handle: done.handle, execution: options?.execution, ...options?.execution },
      clientId,
      deployment: request.deployment,
    };
  }
  const using = (session, extra = {}) => ({
    clientId: session.clientId,
    deployment: session.deployment,
    use: { ...session.use, ...extra },
  });
  async function clocks(session) {
    const records = await lab.admin.query(
      `
      SELECT authenticated_at,last_activity,last_seen,absolute_until,idle_ms,envelope
      FROM heimdall_bindings.session_records WHERE family_id=$1`,
      [session.familyId],
    );
    assert.equal(records.rowCount, 1);
    return records.rows[0];
  }

  try {
    // I4. Current policy tightens just the matching client/workspace. A
    // refresh by the other SDK rotates the tokens without advancing clocks.
    const nativeScope = scoped("mobile");
    issuer.setRule(nativeScope, "north", {
      revision: 1,
      authenticationAgeMs: 30000,
      idleMs: 30000,
    });
    const north = await issue(first, "mobile", "mira", {
      workspaceId: "north",
      label: "Device <North>",
    });
    const south = await issue(second, "mobile", "mira", { workspaceId: "south" });
    const web = await issue(first, "web", "mira");
    const cli = await issue(second, "cli", "other");
    const before = await clocks(north);
    assert.match(before.envelope, /^hr1\.initial\./);
    assert.equal(JSON.stringify(before).includes(north.request.issue.tokens.accessToken), false);
    assert.equal(JSON.stringify(before).includes(north.request.issue.tokens.refreshToken), false);
    assert.equal(
      (await value(second, "use", using(north, { workspaceId: "north" }))).subject,
      "mira",
    );
    const refreshed = await value(second, "refresh", {
      ...using(north, { workspaceId: "north", activity: true }),
      key: "successor",
    });
    assert.equal(refreshed.revision, 2);
    const { envelope, ...remaining } = await clocks(north);
    assert.match(envelope, /^hr1\.successor\./);
    const { envelope: _oldEnvelope, ...original } = before;
    assert.deepEqual(remaining, original, "rotation changed persisted session clocks");
    await value(first, "use", using(north, { workspaceId: "north" }));
    issuer.setRule(nativeScope, "north", { revision: 2, authenticationAgeMs: 1000 });
    await refuse(
      second,
      "use",
      using(north, { workspaceId: "north", activity: true }),
      "reauth_required",
    );
    await refuse(second, "refresh", using(north, { workspaceId: "north" }), "reauth_required");
    await value(second, "use", using(north, { workspaceId: "south", activity: true }));
    issuer.setRule(nativeScope, "north", { revision: 3, authenticationAgeMs: 30000 });
    await refuse(first, "check", using(north, { workspaceId: "north" }), "reauth_required");
    await value(first, "use", using(south, { workspaceId: "south" }));

    issuer.setRule(nativeScope, "south", "outage");
    const outageBefore = await clocks(south);
    await refuse(
      first,
      "use",
      using(south, { workspaceId: "south", activity: true }),
      "unavailable",
    );
    assert.deepEqual(await clocks(south), outageBefore);
    issuer.setRule(nativeScope, "south", null);

    // The page cursor and AES-GCM record work across languages. Corruption
    // of a single family's ciphertext is refused and leaves the sibling live.
    const page = await value(first, "list", { actor, target: "mira", page: { limit: 1 } });
    assert.equal(page.sessions.length, 1);
    assert.ok(page.nextCursor);
    const tail = await value(second, "list", {
      actor,
      target: "mira",
      page: { cursor: page.nextCursor },
    });
    assert.equal(tail.sessions.length, 2);
    await refuse(
      second,
      "list",
      { actor: { ...stranger }, target: "mira", page: { cursor: page.nextCursor } },
      "forbidden",
    );
    await lab.admin.query(
      "UPDATE heimdall_bindings.session_records SET envelope=$1 WHERE family_id=$2",
      [before.envelope, north.familyId],
    );
    try {
      await refuse(first, "use", using(north), "unavailable");
      await value(first, "use", using(south));
    } finally {
      await lab.admin.query(
        "UPDATE heimdall_bindings.session_records SET envelope=$1 WHERE family_id=$2",
        [envelope, north.familyId],
      );
    }

    // A missing resolver revision can hide a tighter policy. A later
    // permissive revision cannot revive established workspace evidence.
    issuer.setRule(nativeScope, "south", { revision: 1, authenticationAgeMs: 30000 });
    await value(first, "check", using(south, { workspaceId: "south" }));
    issuer.setRule(nativeScope, "south", { revision: 3, authenticationAgeMs: 30000 });
    await refuse(second, "check", using(south, { workspaceId: "south" }), "reauth_required");
    await value(second, "check", using(south));
    const recovered = await issue(first, "mobile", "policy-recovery", { workspaceId: "south" });
    await value(second, "use", using(recovered, { workspaceId: "south" }));
    issuer.setRule(nativeScope, "south", { revision: 2, authenticationAgeMs: 1000 });
    await refuse(first, "check", using(recovered, { workspaceId: "south" }), "unavailable");
    issuer.setRule(nativeScope, "south", { revision: 3, authenticationAgeMs: 30000 });

    // Drive the primary database right up to the boundary without waiting
    // for wall-clock idle intervals to pass.
    const idle = await issue(first, "cli", "idle-person");
    await lab.admin.query(
      `
      UPDATE heimdall_bindings.session_records SET
        last_activity=floor(extract(epoch FROM clock_timestamp())*1000)::bigint-$2::bigint,
        last_seen=floor(extract(epoch FROM statement_timestamp())*1000)::bigint-$2::bigint
      WHERE family_id=$1`,
      [idle.familyId, clients.cli.idleMs],
    );
    await refuse(second, "use", using(idle, { activity: true }), "reauth_required");
    await refuse(second, "refresh", using(idle), "reauth_required");
    const absolute = await issue(first, "web", "absolute-person");
    await lab.admin.query(
      `
      UPDATE heimdall_bindings.session_records SET
        absolute_until=floor(extract(epoch FROM clock_timestamp())*1000)::bigint
      WHERE family_id=$1`,
      [absolute.familyId],
    );
    await refuse(second, "use", using(absolute, { activity: true }), "reauth_required");
    const room = "idle-room";
    issuer.setRule(nativeScope, room, { revision: 1, idleMs: 300000 });
    const quiet = await issue(first, "mobile", "quiet-person", { workspaceId: room });
    await lab.admin.query(
      `
      UPDATE heimdall_bindings.session_workspace_activity SET
        last_activity=floor(extract(epoch FROM clock_timestamp())*1000)::bigint-300000
      WHERE family_id=$1 AND workspace_id=$2`,
      [quiet.familyId, room],
    );
    await refuse(
      second,
      "use",
      using(quiet, { workspaceId: room, activity: true }),
      "reauth_required",
    );
    await value(second, "use", using(quiet, { workspaceId: "another-room" }));

    // I5. A session's public management ID cannot be used as a session
    // handle, and ownership is checked even when the target comes from a caller.
    await refuse(
      second,
      "use",
      { ...using(north), use: { handle: north.familyId } },
      "unauthenticated",
    );
    await refuse(
      second,
      "use",
      { ...using(north), use: { handle: north.request.issue.tokens.accessToken } },
      "unauthenticated",
    );
    const one = { actor, target: north.familyId, operationId: "drop-one" };
    await refuse(first, "revoke", { ...one, actor: stranger }, "forbidden");
    const firstCut = await value(first, "revoke", one);
    await refuse(second, "use", using(north), "unauthenticated");
    await refuse(second, "refresh", using(north), "unauthenticated");
    await value(second, "use", using(south));
    assert.deepEqual(await value(second, "revoke", one), { ...firstCut, replayed: true });
    const afterSingle = await value(second, "list", { actor, target: "mira", page: {} });
    assert.ok(afterSingle.sessions.find((item) => item.sessionId === north.familyId)?.revokedAt);

    // Hold the provider reply until the subject cutoff commits. The
    // reservation also blocks a competing refresh before provider dispatch.
    const oldFlow = await prepare(first, "mobile", "mira");
    const gate = issuer.holdRefresh(south.request.issue.tokens.refreshToken);
    const inFlight = send(second, "refresh", using(south));
    try {
      await Promise.race([
        gate.arrived,
        inFlight.then(() => {
          throw new Error("Refresh did not reach the provider");
        }),
      ]);
      await refuse(first, "refresh", using(south), "unavailable");
      const request = { actor, target: "mira", operationId: "drop-mira" };
      const subjectCut = await value(first, "revokeAll", request);
      gate.release();
      assert.equal((await inFlight).error, "unauthenticated");
      await refuse(second, "issue", oldFlow, "unauthenticated");
      await refuse(second, "use", using(web), "unauthenticated");
      await value(first, "use", using(cli));
      const newer = await issue(second, "mobile", "mira");
      assert.deepEqual(await value(second, "revokeAll", request), {
        ...subjectCut,
        replayed: true,
      });
      await value(first, "use", using(newer));
    } finally {
      gate.release();
      await inFlight;
    }

    // Client cutoff applies across subjects and workspace selection. A
    // separate product, environment and registered client retain access.
    const otherProduct = await issue(first, "mobile", "mira", {
      deployment: { ...deployment, productId: "second-product" },
    });
    const otherEnv = await issue(first, "mobile", "mira", {
      deployment: { ...deployment, environment: `${deployment.environment}-staging` },
    });
    const freshWeb = await issue(first, "web", "mira");
    const oldMobile = await issue(first, "mobile", "other");
    const clientPending = await prepare(second, "mobile", "other");
    const clientCut = { actor: operator, target: "mobile", operationId: "drop-mobile" };
    await refuse(second, "revokeByClient", { ...clientCut, actor }, "forbidden");
    await value(first, "use", using(oldMobile));
    const cut = await value(first, "revokeByClient", clientCut);
    await refuse(second, "use", using(oldMobile), "unauthenticated");
    await refuse(second, "refresh", using(oldMobile), "unauthenticated");
    await refuse(second, "issue", clientPending, "unauthenticated");
    for (const sibling of [otherProduct, otherEnv, freshWeb])
      await value(second, "use", using(sibling));
    const newMobile = await issue(second, "mobile", "other");
    assert.deepEqual(await value(second, "revokeByClient", clientCut), { ...cut, replayed: true });
    await refuse(second, "revokeByClient", { ...clientCut, target: "web" }, "conflict");
    await value(first, "use", using(newMobile));

    // A request that already read the binding and is awaiting the
    // provider has not yet received authorization and must recheck.
    const browserFlight = await issue(first, "web", "browser-flight");
    const liveGate = issuer.holdAccess(browserFlight.request.issue.tokens.accessToken);
    const verification = send(second, "use", using(browserFlight, { activity: true }));
    try {
      await Promise.race([
        liveGate.arrived,
        verification.then(() => {
          throw new Error("Access did not reach the provider");
        }),
      ]);
      await value(first, "revoke", {
        actor: { principal: principal(deployment.issuer, "browser-flight") },
        target: browserFlight.familyId,
        operationId: "held-browser",
      });
      liveGate.release();
      assert.equal((await verification).error, "unauthenticated");
      await value(first, "use", using(freshWeb));
    } finally {
      liveGate.release();
      await verification;
    }

    // I6. A post-commit check against either replica fails closed during
    // revocation-store or identity-provider failure.
    await lab.setAvailable(false);
    try {
      await refuse(first, "use", using(newMobile), "unavailable");
      await refuse(second, "refresh", using(newMobile), "unavailable");
    } finally {
      await lab.setAvailable(true);
    }
    await value(second, "use", using(newMobile));
    issuer.inactivate(newMobile.request.issue.tokens.accessToken);
    await refuse(first, "use", using(newMobile), "unauthenticated");
    await value(second, "use", using(freshWeb));

    // Fault the cutoff receipt, then re-run with the same operation key.
    // No barrier survives the failed audit transaction.
    await lab.admin.query(`
      CREATE FUNCTION heimdall_bindings.test_failed_receipt() RETURNS trigger LANGUAGE plpgsql AS
      'BEGIN RAISE EXCEPTION ''simulated audit failure''; END';
      CREATE TRIGGER test_failed_receipt BEFORE INSERT ON heimdall_bindings.receipts
        FOR EACH ROW EXECUTE FUNCTION heimdall_bindings.test_failed_receipt();
    `);
    const auditFailure = { actor, target: freshWeb.familyId, operationId: "audit-unavailable" };
    try {
      await refuse(first, "revoke", auditFailure, "audit_unavailable");
      await value(second, "use", using(freshWeb));
    } finally {
      await lab.admin.query(`
        DROP TRIGGER test_failed_receipt ON heimdall_bindings.receipts;
        DROP FUNCTION heimdall_bindings.test_failed_receipt();
      `);
    }
    await value(first, "revoke", auditFailure);
    await refuse(second, "use", using(freshWeb), "unauthenticated");

    // Retire every family of a deactivated person, including refresh already
    // at the provider. The provider port keeps accepting the old material.
    const directoryDeployment = { ...deployment, issuer: issuer.address };
    const employee = "employee";
    const directoryCommand = { deployment: directoryDeployment, target: employee };
    const employeeWeb = await issue(first, "web", employee, { deployment: directoryDeployment });
    const employeeMobile = await issue(second, "mobile", employee, {
      deployment: directoryDeployment,
    });
    const heldLogin = await prepare(second, "cli", employee, { deployment: directoryDeployment });
    const otherIdentity = await issue(first, "web", "sibling", { deployment: directoryDeployment });
    const otherDeployment = await issue(first, "web", employee, {
      deployment: { ...directoryDeployment, environment: `${deployment.environment}-other` },
    });
    const otherDirectoryProduct = await issue(first, "web", employee, {
      deployment: { ...directoryDeployment, productId: "directory-sibling" },
    });
    const refreshHold = issuer.holdRefresh(employeeMobile.request.issue.tokens.refreshToken);
    const employeeRefresh = send(second, "refresh", using(employeeMobile));
    try {
      await Promise.race([
        refreshHold.arrived,
        employeeRefresh.then(() => {
          throw new Error("Directory refresh did not reach the provider");
        }),
      ]);
      issuer.setDirectoryState(employee, "INACTIVE");
      await lab.admin.query(`
        CREATE FUNCTION heimdall_bindings.fail_directory_receipt() RETURNS trigger LANGUAGE plpgsql AS
        'BEGIN RAISE EXCEPTION ''simulated directory cutoff audit failure''; END';
        CREATE TRIGGER fail_directory_receipt BEFORE INSERT ON heimdall_bindings.receipts
          FOR EACH ROW EXECUTE FUNCTION heimdall_bindings.fail_directory_receipt();
      `);
      try {
        await refuse(first, "observeDirectory", directoryCommand, "audit_unavailable");
        assert.equal((await value(first, "readIdentityDenial", directoryCommand)).denied, false);
        await value(first, "use", using(employeeWeb));
      } finally {
        await lab.admin.query(`
          DROP TRIGGER fail_directory_receipt ON heimdall_bindings.receipts;
          DROP FUNCTION heimdall_bindings.fail_directory_receipt();
        `);
      }
      assert.equal((await value(first, "observeDirectory", directoryCommand)).state, "inactive");
      assert.equal((await value(first, "readIdentityDenial", directoryCommand)).denied, true);
      await refuse(first, "use", using(employeeWeb), "unauthenticated");
      const cleanup = await lab.admin.query(
        `
        UPDATE heimdall_directory.deactivations SET completed=true
        WHERE product_id=$1 AND environment=$2 AND issuer=$3 AND subject=$4
        RETURNING revision::text`,
        [deployment.productId, deployment.environment, issuer.address, employee],
      );
      assert.equal(cleanup.rowCount, 1);
      issuer.setDirectoryState(employee, "ACTIVE");
      const reactivation = { ...directoryCommand, revision: cleanup.rows[0].revision };
      await value(first, "prepareDirectoryReactivation", reactivation);
      await value(first, "releaseDirectoryReactivation", reactivation);
      assert.equal((await value(first, "readIdentityDenial", directoryCommand)).denied, false);
      refreshHold.release();
      assert.equal((await employeeRefresh).error, "unauthenticated");
      assert.equal((await value(second, "readIdentityDenial", directoryCommand)).denied, false);
      await refuse(second, "use", using(employeeWeb), "unauthenticated");
      await refuse(second, "refresh", using(employeeWeb), "unauthenticated");
      await refuse(second, "issue", heldLogin, "unauthenticated");
      for (const clientId of ["web", "mobile"]) {
        assert.equal(
          await value(first, "retryProviderCleanup", {
            deployment: directoryDeployment,
            actor: operator,
            clientId,
          }),
          "confirmed",
        );
      }
      assert.equal(issuer.refreshable(employeeWeb.request.issue.tokens.refreshToken), false);
      const directorySuccessor = issuer.successor(employeeMobile.request.issue.tokens.refreshToken);
      assert.equal(issuer.refreshable(directorySuccessor.refreshToken), false);
      for (const unaffected of [otherIdentity, otherDeployment, otherDirectoryProduct])
        await value(second, "use", using(unaffected));
      const reactivated = await issue(second, "web", employee, { deployment: directoryDeployment });
      await value(first, "use", using(reactivated));
      await value(first, "observeIdentityInactive", directoryCommand);
      await refuse(second, "use", using(reactivated), "unauthenticated");
    } finally {
      refreshHold.release();
      await employeeRefresh;
    }

    // Two provider identities for one agent. Swapping execution evidence or
    // retiring one credential never allows that slot to ride on the other.
    const register = (id) => ({
      actor: "operator",
      agentId: "agent-one",
      operationId: `register-${id}`,
      credentialId: `slot-${id}`,
      registration: {
        kind: "machine",
        issuer: deployment.issuer,
        subject: `machine-${id}`,
        keyIds: [`key-${id}`],
      },
    });
    for (const slot of ["a", "b"])
      await value(first, "bind", { clientId: "web", credential: register(slot) });
    const ids = (id) => ({ credentialId: `slot-${id}`, executionId: `work-${id}` });
    const agentA = await issue(first, "web", "machine-a", { execution: ids("a"), keyId: "key-a" });
    const agentB = await issue(second, "web", "machine-b", { execution: ids("b"), keyId: "key-b" });
    assert.equal((await value(second, "use", using(agentA))).family.principal, "agent-one");
    await refuse(
      second,
      "use",
      using(agentA, { execution: ids("b"), ...ids("b") }),
      "unauthenticated",
    );
    await value(first, "rotate", {
      clientId: "web",
      credential: { ...register("c"), previousId: "slot-a" },
    });
    await refuse(second, "use", using(agentA), "unauthenticated");
    assert.equal((await value(second, "use", using(agentB))).subject, "machine-b");

    // I8. The authorization-code bridge requires the exact one-time proof.
    // A replay or a refresh reply using an old family handle cannot issue.
    const pending = await prepare(first, "cli", "mira");
    const wrong = {
      ...pending,
      issue: {
        ...pending.issue,
        evidence: { ...pending.issue.evidence, flowDigest: "a".repeat(64) },
      },
    };
    await refuse(second, "issue", wrong, "unauthenticated");
    await value(second, "issue", pending);
    await refuse(first, "issue", pending, "unauthenticated");

    // The enterprise evidence remains sealed and survives mixed readers and refresh.
    const verifiedAt = Date.now();
    const evidence = {
      ...deployment,
      subject: "enterprise-person",
      clientId: "web",
      tenantId: "enterprise",
      organizationId: "organization",
      policyVersion: "policy",
      providerId: "provider",
      protocol: "oidc",
      upstreamSubject: "external-subject",
      providerSessionId: "provider-session",
      authTime: Math.floor(verifiedAt / 1000) * 1000,
      verifiedAt,
    };
    delete evidence.audience;
    const enterprise = await issue(first, "web", evidence.subject, {
      workspaceId: "enterprise",
      enterpriseEvidence: evidence,
    });
    assert.equal(
      (await value(second, "use", using(enterprise, { workspaceId: "enterprise" })))
        .hasEnterpriseEvidence,
      true,
    );
    await value(second, "refresh", using(enterprise, { workspaceId: "enterprise" }));
    assert.equal(
      (await value(first, "use", using(enterprise, { workspaceId: "enterprise" })))
        .hasEnterpriseEvidence,
      true,
    );
    const records = await clocks(enterprise);
    assert.equal(records.envelope.includes(evidence.providerSessionId), false);
    await verifyProviderCleanup({
      lab,
      issuer,
      first,
      second,
      deployment,
      send,
      value,
      refuse,
      issue,
      using,
      actor,
      operator,
    });
    if (observations && writer === reader) {
      await exactDeadlines({
        lab,
        issuer,
        deployment,
        worker: first,
        clients,
        issue,
        using,
        value,
        refuse,
        observe: (profile, details) =>
          observations.observer(
            deployment,
            "I4",
            [writer],
            "contract",
            profile,
          )("policy-deadline", { ...details, processes: [first.pid] }),
      });
    }
  } finally {
    await Promise.allSettled([first.stop(), second.stop()]).then((results) => {
      for (const result of results) if (result.status === "rejected") throw result.reason;
    });
  }
  console.log(`session runtime ${writer} → ${reader} passed`);
}

async function legacyDenial(lab, issuer, language) {
  const deployment = { ...fixture, environment: `legacy-${language}`, issuer: issuer.address };
  const target = "legacy-employee";
  const hash = Buffer.from(digest(principal(deployment.issuer, target)), "hex");
  await lab.admin.query(
    `
    INSERT INTO heimdall.records(product_id,environment,kind,key_hash,key_id,envelope,expires_at,identity_hash)
    VALUES($1,$2,'session',$3,'fixture','test',0,$3)`,
    [deployment.productId, deployment.environment, hash],
  );
  issuer.setDirectoryState(target, "INACTIVE");
  const peer = worker(lab.commands[language], lab.dbURL, issuer.address);
  try {
    const result = await peer.call({ op: "observeDirectory", deployment, target });
    assert.equal(result.ok?.state, "inactive", `${language} legacy directory denied its writer`);
    const { rows } = await lab.admin.query(
      `
      SELECT EXISTS(SELECT 1 FROM heimdall.identity_denials WHERE product_id=$1 AND environment=$2 AND identity_hash=$3) AS denied,
        EXISTS(SELECT 1 FROM heimdall.records WHERE product_id=$1 AND environment=$2 AND identity_hash=$3) AS existing`,
      [deployment.productId, deployment.environment, hash],
    );
    assert.deepEqual(rows, [{ denied: true, existing: false }]);
  } finally {
    await peer.stop();
  }
}

await withLab((lab) =>
  withIssuerPort(async (issuer) => {
    for (const language of ["ts", "go"]) await legacyDenial(lab, issuer, language);
    await lab.activate();
    for (const writer of ["ts", "go"]) {
      for (const reader of ["ts", "go"]) await pair(lab, issuer, writer, reader);
    }
  }),
);

if (observations) {
  console.log(JSON.stringify({ sessionObservations: observations.finish(evidencePath, 6) }));
}
