import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { activate, attempt, clients, login, matrix, openPair, withIdentityLab } from "../lab.mjs";
import { withEnterpriseDirectories } from "./fixture.mjs";
import { withEnterpriseTLS } from "./tls.mjs";
import { waitFor } from "../../issuer/lifecycle.mjs";
import { evidence } from "../../acceptance/evidence.mjs";
import {
  enterpriseRecorder,
  guardedRequest,
  familySnapshot,
  assertSameFamilies,
} from "./observations.mjs";

const federationCallbackUri = "https://enterprise-fixture.example.invalid/federation";
const viewer = "viewer";
const approver = "approver";
const installedDirectory = new WeakSet();
const permission = "invoice.read";
let stage = "startup";
let currentPair = "setup";

export function managedProbeDiagnostic(error) {
  const text = error?.message?.split("\n", 1)[0] ?? "";
  if (
    /^(?:Issuer lab: timed out waiting for [A-Za-z ]+|ZITADEL fixture (?:GET|POST|PATCH|DELETE) refused with HTTP \d{3}(?: \(\d+\))?|Keycloak fixture configuration refused, HTTP \d{3}|A non-SCIM user acquired an external ID|Scoped directory did not identify a non-SCIM user|Fixture email does not match the issuer record|Identity ownership mismatch|SCIM fixture user was not provisioned|Upstream fixture user lookup failed|Keycloak did not retain the persistent SAML NameID)$/.test(
      text,
    )
  )
    return currentPair + " " + stage + ". " + text;
  return (
    currentPair +
    " " +
    stage +
    "." +
    (/^(?:ts|go) (?:worker ended or timed out at )?(?:init|begin|advance|authenticate|refresh|can|create|roles|add|remove|revoke|transferOwnership|directoryObserve|directoryPending|directoryCleanup|directoryPrepare|directoryRelease|claimCount)(?: result category)?$/.test(
      text,
    )
      ? " " +
        text +
        ([
          "invalid_argument",
          "unauthenticated",
          "forbidden",
          "unavailable",
          "not_found",
          "conflict",
          "unexpected",
        ].includes(error.actual)
          ? " (" + error.actual + ")"
          : "")
      : "")
  );
}

function policy(directory, enrollment = { kind: "public" }) {
  return {
    revision: "proof-v1",
    methods: ["sso"],
    enrollment,
    sso: { ...directory.policy, maxAgeMs: 900_000 },
  };
}

async function observeDirectory(directory, subject, activation) {
  const { scim } = directory;
  try {
    const [record, identity] = await Promise.all([
      scim.lookup(subject),
      scim.readIdentity(subject),
    ]);
    const user = identity.user;
    assert(
      record.id === subject &&
        user?.userId === subject &&
        user.details?.resourceOwner === directory.organizationId,
      "SCIM observation belongs to another identity or organization",
    );
    const state = user.state === "USER_STATE_ACTIVE" && record.active ? "active" : "inactive";
    return {
      issuer: scim.issuer,
      organizationId: directory.organizationId,
      subject,
      state,
      externalId: record.externalId,
      ...(activation ? { activationId: "scim-" + activation.sequence } : {}),
    };
  } catch (error) {
    if (error?.status !== 404) throw error;
    return {
      issuer: scim.issuer,
      organizationId: directory.organizationId,
      subject,
      state: "missing",
    };
  }
}

async function createWorkspace(worker, name) {
  const result = await worker.call("create", { actor: "operator", name, key: randomUUID() });
  assert(result?.workspaceId && result.status === "active", "Managed workspace was not active");
  return result.workspaceId;
}

async function federationFinish(
  lab,
  a,
  b,
  directory,
  workspaceId,
  settings,
  intent = "sign-in",
  profile = "browser",
  prepared,
) {
  const { binding, input, verifier } =
    prepared?.turn ??
    attempt(lab, profile, {
      workspaceId,
      method: "sso",
      intent,
    });
  stage = directory.protocol + " SDK begin";
  const started = prepared?.progress ?? (await a.call("begin", { input }, undefined, settings));
  assert(started.step === "federation" && started.url, "SDK did not start federation");
  stage = directory.protocol + " upstream sign-in";
  const url = await directory.followRedirect(started.url, federationCallbackUri);
  stage = directory.protocol + " SDK federation callback";
  const grant = await b.call(
    "advance",
    {
      input: { ...binding, ref: started.ref, step: "federation", callbackUrl: url.href },
    },
    undefined,
    settings,
  );
  assert(grant.step === "callback" && grant.url, "SDK did not exchange the federation callback");
  return {
    input: {
      ...binding,
      ref: grant.ref,
      step: "callback",
      callbackUrl: grant.url,
      ...(verifier ? { verifier } : {}),
    },
  };
}

async function authenticate(worker, credential, actor, expected, settings) {
  const principal = await worker.call("authenticate", { credential, actor }, undefined, settings);
  assert(
    principal.subject === expected && principal.kind === "human",
    "SDK authenticated the wrong subject",
  );
}

async function can(worker, session, workspace, allowed, settings, expectedError) {
  const { actor, subject, credential } = session;
  // Each product request obtains a fresh SDK-created principal from the same durable handle.
  await authenticate(worker, credential, actor, subject, settings);
  const result = await worker.call(
    "can",
    { actor, workspace, permission },
    expectedError,
    settings,
  );
  if (!expectedError)
    assert.equal(result.allowed, allowed, "Incorrect workspace authorization result");
}

async function activationEvent(directory, type) {
  let activation;
  await waitFor(
    async () => {
      activation = (await directory.scim.events(directory.subject)).findLast(
        (event) => event.type === type,
      );
      return Boolean(activation);
    },
    "SCIM activation observation",
    15_000,
  );
  return activation;
}

async function recordCount(lab) {
  const { rows } = await lab.sql.query("SELECT count(*) AS count FROM heimdall_bindings.families");
  return rows[0].count;
}

async function auditEvents(lab, subject, tenantId) {
  const { config } = lab.options;
  const { rows } = await lab.sql.query(
    "SELECT event->>'payload' AS payload FROM heimdall.audit_events WHERE product_id = $1 AND environment = $2",
    [config.productId, config.environment],
  );
  return rows
    .map(({ payload }) => JSON.parse(Buffer.from(payload, "base64url").toString("utf8")))
    .filter((event) => event.tenantId === tenantId && event.actor?.subject === subject);
}

async function memberOperations(lab, workspace, subject) {
  const { config } = lab.options;
  const { rows } = await lab.sql.query(
    "SELECT state, intent_payload, dispatch_count FROM heimdall_managed.operations WHERE product_id = $1 AND environment = $2 AND workspace_id = $3 AND kind = 'add_member'",
    [config.productId, config.environment, workspace],
  );
  return rows.flatMap((row) => {
    const intent = JSON.parse(row.intent_payload.toString("utf8"));
    return intent.target?.subject === subject
      ? [{ state: row.state, dispatches: Number(row.dispatch_count), roles: intent.roles }]
      : [];
  });
}

async function directRelations(lab, workspace, subject) {
  const user =
    "user:" + Buffer.from(JSON.stringify([lab.stack.issuer, subject])).toString("base64url");
  const object = "workspace:" + workspace;
  const { openfga, key } = lab.graph;
  const response = await fetch(openfga.url + "/stores/" + openfga.storeId + "/read", {
    method: "POST",
    headers: { authorization: "Bearer " + key, "content-type": "application/json" },
    body: JSON.stringify({
      tuple_key: { object, user },
      consistency: "HIGHER_CONSISTENCY",
      page_size: 100,
    }),
    signal: AbortSignal.timeout(5_000),
    redirect: "error",
  });
  assert(response.ok, "Independent graph read failed");
  const { tuples, continuation_token: next } = await response.json();
  assert(
    Array.isArray(tuples) &&
      !next &&
      tuples.every(({ key }) => key.object === object && key.user === user),
    "Independent graph read escaped its scope or page",
  );
  return tuples.map(({ key }) => key.relation).sort();
}

async function issue(
  lab,
  begin,
  advance,
  directory,
  workspace,
  settings,
  intent,
  profile,
  expected,
) {
  const purpose = stage;
  const finish = await federationFinish(
    lab,
    begin,
    advance,
    directory,
    workspace,
    settings,
    intent,
    profile,
  );
  stage = purpose + " (" + directory.protocol + " " + intent + " code exchange)";
  const completed = await begin.call("advance", finish, expected, settings);
  if (expected) return;
  assert(
    completed.kind === "completed" && completed.session?.handle,
    "Federated login did not issue a session",
  );
  return completed.session;
}

async function rejectFallbacks(lab, a, b, policies, north, northUser, unmapped, record) {
  stage = "mandatory SSO fallback refusal";
  const initial = await recordCount(lab);
  const invitePolicy = {
    ...policy(northUser, { kind: "invitation-only", roles: [viewer] }),
    methods: ["password", "sso"],
    allowRecovery: true,
  };
  const invitationRef = randomUUID();
  const invite = {
    invitationId: invitationRef,
    workspaceId: north,
    recipient: { issuer: lab.stack.issuer, subject: unmapped.subject },
    expiresAt: Date.now() + 60_000,
    roles: [viewer],
  };
  const settings = {
    policies: { ...policies, [north]: invitePolicy },
    invitationRef,
    invitation: invite,
    sponsor: lab.users.operator.id,
    expectedRecipient: unmapped.subject,
  };
  const before = await Promise.all([a.call("claimCount"), b.call("claimCount")]);
  for (const profile of clients) {
    for (const extra of [
      { intent: "sign-in", method: "password" },
      { intent: "enroll", method: "password", invitationRef },
      { intent: "recover", method: "password" },
      { intent: "enroll", method: "register", invitationRef },
    ]) {
      const { input } = attempt(lab, profile, { workspaceId: north, ...extra });
      if (extra.intent === "recover") delete input.codeChallenge;
      await a.call("begin", { input }, "forbidden", settings);
      await b.call("begin", { input }, "forbidden", settings);
    }
  }
  assert.equal(await recordCount(lab), initial, "A refused SSO fallback created a session");
  assert.deepEqual(
    await directRelations(lab, north, unmapped.subject),
    [],
    "A refused invitation added graph access",
  );
  assert.deepEqual(await Promise.all([a.call("claimCount"), b.call("claimCount")]), before);
  assert.deepEqual(await memberOperations(lab, north, unmapped.subject), []);
  record(
    "I2",
    "invitation-sso-bypass",
    "refused",
    ["no-grant", "no-invitation-consumption"],
    invitationRef,
  );
  record("I7", "strict-sso-fallback", "refused", ["no-alternate-factor"], invitationRef);
}

async function revocationReceipt(lab, key, sessionId) {
  const { rows } = await lab.sql.query(
    "SELECT EXISTS(SELECT 1 FROM heimdall_bindings.receipts WHERE operation_id = $1 AND target_type = 'family' AND target_id = $2) AS saved",
    [key, sessionId],
  );
  return rows[0].saved;
}

async function isolateRevocationStore(lab, worker, credential, settings, workspace, record) {
  const families = await familySnapshot(lab);
  const role = new URL(lab.db.writerURL).username;
  assert(/^[a-z][a-z0-9_]+$/.test(role), "Unexpected disposable writer name");
  const grant = "EXECUTE ON FUNCTION heimdall_bindings.apply(jsonb)";
  await lab.sql.query(`REVOKE ${grant} FROM "${role}"`);
  try {
    const operation = await guardedRequest(
      lab,
      worker,
      credential,
      settings,
      workspace,
      "unavailable",
    );
    await worker.call("refresh", { credential }, "unavailable", settings);
    assertSameFamilies(families, await familySnapshot(lab));
    record(
      "I6",
      "revocation-store-outage",
      "unavailable",
      ["no-protected-write", "no-cached-allow"],
      operation,
    );
    record("I6", "refresh-store-outage", "unavailable", ["no-new-family"], operation);
  } finally {
    await lab.sql.query(`GRANT ${grant} TO "${role}"`);
  }
}

async function installDirectoryLifecycle(lab) {
  if (installedDirectory.has(lab.sql)) return;
  const role = new URL(lab.db.writerURL).username;
  assert(/^[a-z][a-z0-9_]+$/.test(role), "Unexpected disposable writer name");
  for (const revision of [1, 2, 3, 4, 5, 6, 7, 8, 9]) {
    const migration = new URL(
      `../../../contracts/persistence/directory/000${revision}.sql`,
      import.meta.url,
    );
    await lab.sql.query(await readFile(migration, "utf8"));
  }
  await lab.sql.query(`
    GRANT USAGE ON SCHEMA heimdall_directory TO "${role}";
    GRANT USAGE ON SEQUENCE heimdall_directory.cleanup_revision TO "${role}";
    GRANT SELECT, INSERT, UPDATE ON heimdall_directory.deactivations TO "${role}";
    GRANT SELECT ON heimdall_directory.enrollments TO "${role}";
    GRANT DELETE ON heimdall.identity_denials TO "${role}";
  `);
  installedDirectory.add(lab.sql);
}

async function cleanupDirectory(lab, a, b, directory, manager, managerSettings, workspace) {
  const observer = {
    target: directory.subject,
    organizationId: directory.organizationId,
    token: directory.scim.readerToken,
  };
  assert.equal((await a.call("directoryObserve", observer)).state, "inactive");
  const pending = await b.call("directoryPending", observer);
  const revision = pending.find((item) => item.subject === directory.subject)?.revision;
  assert(revision, "The peer cannot see the durable deactivation");
  await authenticate(b, manager.credential, manager.actor, manager.subject, managerSettings);
  const cleaned = await b.call(
    "directoryCleanup",
    { ...observer, revision, actor: manager.actor, workspaces: [workspace] },
    undefined,
    managerSettings,
  );
  assert.equal(cleaned.status, "confirmed");
  assert.deepEqual(await directRelations(lab, workspace, directory.subject), []);
  return { ...observer, revision };
}

export async function managedEnterpriseLane(lab, pair, { directories }, protocol, results) {
  assert(["saml", "oidc"].includes(protocol));
  const secondary = protocol === "saml" ? "oidc" : "saml";
  currentPair = pair.join("-") + " " + protocol;
  stage = "install directory lifecycle";
  await installDirectoryLifecycle(lab);
  stage = "provision mapped North identity";
  const email = "same-pair-" + randomUUID() + "@example.invalid";
  const northUser = await directories[protocol].provision({ email });
  stage = "provision directory lifecycle manager";
  const manager = await directories[protocol].provision({
    email: "manager-" + randomUUID() + "@example.invalid",
  });
  stage = "provision mapped South identity";
  const southUser = await directories[secondary].provision({ email });
  stage = "provision unmapped identity";
  const unmapped = await directories[protocol].provision({
    email: "unmapped-" + randomUUID() + "@example.invalid",
    mapped: false,
  });
  stage = "observe SCIM activation";
  assert(
    northUser.email === southUser.email && northUser.subject !== southUser.subject,
    "Independent directories shared an identity",
  );
  assert.equal(northUser.protocol, protocol);
  assert.equal(southUser.protocol, secondary);
  assert(
    [403, 404].includes(await northUser.scim.status(southUser.subject, southUser.organizationId)),
  );
  assert.equal(await northUser.scim.readerMutationStatus(northUser.subject), 403);
  const initialActivation = await activationEvent(northUser, "user.human.added");
  stage = "open workers";
  return openPair(
    lab,
    pair,
    async (a, b) => {
      stage = "operator sign-in";
      const operator = await login(lab, a, b);
      const operatorSubject = lab.users.operator.id;
      await authenticate(a, operator.credential, "operator", operatorSubject);
      stage = "workspace creation";
      const north = await createWorkspace(b, "North " + protocol);
      const south = await createWorkspace(b, "South " + secondary);
      const record = enterpriseRecorder(results, lab, a, b, protocol, north);
      for (const [workspace, target] of [
        [north, southUser.subject],
        [north, manager.subject],
        [south, northUser.subject],
        [south, southUser.subject],
      ]) {
        stage = b.language + " control membership";
        await authenticate(b, operator.credential, "operator", operatorSubject);
        let status;
        try {
          status = await b.call("add", {
            actor: "operator",
            workspace,
            target,
            roles: [viewer],
            key: randomUUID(),
          });
        } catch (error) {
          const decisions = (await auditEvents(lab, lab.users.operator.id, workspace))
            .filter((event) => event.action === "membership.add_member")
            .map((event) => event.outcome);
          if (
            decisions.length &&
            decisions.every((value) =>
              ["requested", "allow", "deny", "unavailable"].includes(value),
            )
          )
            stage += " (audit " + decisions.join("/") + ")";
          const operations = await memberOperations(lab, workspace, target);
          if (
            operations.length &&
            operations.every(({ state }) =>
              ["pending", "dispatching", "confirmed", "completed", "uncertain"].includes(state),
            )
          )
            stage += " (journal " + operations.map(({ state }) => state).join("/") + ")";
          throw error;
        }
        assert(status.status === "confirmed", "Control membership did not complete");
      }
      const expectedRoles = ["member", lab.graph.expected.roles.viewer.assignment].sort();
      assert.deepEqual(await directRelations(lab, south, northUser.subject), expectedRoles);
      assert.deepEqual(await directRelations(lab, north, southUser.subject), expectedRoles);
      assert.deepEqual(await directRelations(lab, north, northUser.subject), []);

      stage = "delegate directory workspace ownership";
      await authenticate(b, operator.credential, "operator", operatorSubject);
      const transfer = await b.call("transferOwnership", {
        actor: "operator",
        workspace: north,
        target: manager.subject,
        key: randomUUID(),
      });
      assert.equal(transfer.status, "confirmed");
      const policies = {
        [north]: policy(northUser, {
          kind: "scim-only",
          organizationId: northUser.organizationId,
          ruleId: "north-reader",
          roles: [viewer],
        }),
        [south]: policy(southUser),
      };
      const northSettings = {
        policies,
        sponsor: manager.subject,
        expectedRecipient: northUser.subject,
        directory: await observeDirectory(northUser, northUser.subject, initialActivation),
      };
      assert(
        northSettings.directory.state === "active" && northSettings.directory.activationId,
        "Admission did not observe the authorized SCIM activation",
      );

      stage = "reject unmapped enrollment";
      const outside = await recordCount(lab);
      await issue(
        lab,
        a,
        b,
        unmapped,
        north,
        {
          ...northSettings,
          directory: await observeDirectory(unmapped, unmapped.subject),
          expectedRecipient: unmapped.subject,
        },
        "enroll",
        "browser",
        "forbidden",
      );
      assert.equal(await recordCount(lab), outside, "Unmapped user received a session");
      assert.deepEqual(await directRelations(lab, north, unmapped.subject), []);
      assert.deepEqual(await memberOperations(lab, north, unmapped.subject), []);
      const denied = await auditEvents(lab, unmapped.subject, north);
      assert(
        denied.some((event) => event.action === "enrollment.scim_only" && event.outcome === "deny"),
        "No durable refusal receipt for the unmapped user",
      );
      const refusal = denied.find(
        (e) => e.action === "enrollment.scim_only" && e.outcome === "deny",
      );
      record("I2", "unmapped-directory-user", "refused", ["no-grant"], refusal.eventId, [
        refusal.eventId,
      ]);
      await rejectFallbacks(lab, a, b, policies, north, northUser, unmapped, record);

      stage = "first SCIM admission";
      const northCredential = await issue(
        lab,
        a,
        b,
        northUser,
        north,
        northSettings,
        "enroll",
        "browser",
      );
      const northSession = {
        actor: "north",
        credential: northCredential,
        subject: northUser.subject,
      };
      await can(b, northSession, north, true, northSettings);
      assert.deepEqual(await directRelations(lab, north, northUser.subject), expectedRoles);
      const completedGrant = [{ state: "completed", dispatches: 1, roles: [viewer] }];
      assert.deepEqual(
        await memberOperations(lab, north, northUser.subject),
        completedGrant,
        "Admission did not confirm one scoped membership operation",
      );
      const admitted = await auditEvents(lab, northUser.subject, north);
      assert(
        admitted.some(
          (event) => event.action === "enrollment.scim_only" && event.outcome === "allow",
        ),
        "No durable SCIM enrollment receipt",
      );
      assert(
        admitted.some((event) => event.action === permission && event.outcome === "allow"),
        "No durable workspace authorization receipt",
      );

      const admission = admitted.find(
        (e) => e.action === "enrollment.scim_only" && e.outcome === "allow",
      );
      record(
        "I2",
        "scim-admission",
        "enrolled",
        ["explicit-mapping", "only-mapped-roles"],
        admission.eventId,
        [admission.eventId],
      );
      record(
        "I3",
        "scim-user-create",
        "provisioned",
        ["scoped-directory", "durable-receipt"],
        northSettings.directory.activationId,
        [admission.eventId],
      );

      stage = "SCIM profile update preserves the subject and enrollment";
      await northUser.scim.patch(northUser.subject, [
        { op: "replace", path: "name.givenName", value: "Updated" },
      ]);
      await northUser.scim.observe(
        northUser.subject,
        (record) => record.name?.givenName === "Updated",
      );
      const updated = await observeDirectory(northUser, northUser.subject, initialActivation);
      assert.deepEqual(updated, northSettings.directory);
      const allows = (events) =>
        events.filter((e) => e.action === permission && e.outcome === "allow").length;
      await can(a, northSession, north, true, { ...northSettings, directory: updated });
      const updatedEvents = await auditEvents(lab, northUser.subject, north);
      assert.equal(allows(updatedEvents), allows(admitted) + 1);
      const update = updatedEvents.filter(
        (e) =>
          e.action === permission &&
          e.outcome === "allow" &&
          !admitted.some((before) => before.eventId === e.eventId),
      );
      assert.equal(update.length, 1);
      record(
        "I3",
        "scim-user-update",
        "updated",
        ["scoped-directory", "durable-receipt"],
        update[0].eventId,
        [update[0].eventId],
      );
      assert.deepEqual(await memberOperations(lab, north, northUser.subject), completedGrant);

      stage = "source evidence refused at target despite a membership grant";
      await can(b, northSession, south, false, northSettings, "unauthenticated");
      const southCredential = await issue(
        lab,
        b,
        a,
        southUser,
        south,
        { policies },
        "sign-in",
        "browser",
      );
      const southSession = {
        actor: "south",
        credential: southCredential,
        subject: southUser.subject,
      };
      await can(a, southSession, south, true, { policies });
      await can(a, southSession, north, false, northSettings, "unauthenticated");

      assert.deepEqual(await directRelations(lab, north, southUser.subject), expectedRoles);
      assert.deepEqual(await directRelations(lab, south, northUser.subject), expectedRoles);
      record(
        "I3",
        "target-sso-switch",
        "authenticated",
        ["target-sso-evidence", "independent-subjects"],
        admission.eventId,
        [admission.eventId],
      );
      record(
        "I3",
        "source-evidence-at-target",
        "refused",
        ["no-identity-merge", "no-membership-leak"],
        admission.eventId,
      );

      stage = "directory read outage";
      await can(
        b,
        northSession,
        north,
        false,
        { ...northSettings, directoryDown: true },
        "unavailable",
      );
      await can(b, southSession, south, true, { policies });

      for (const profile of clients) {
        stage = profile + " strict SSO sign-in";
        const credential = await issue(
          lab,
          a,
          b,
          northUser,
          north,
          northSettings,
          "sign-in",
          profile,
        );
        await can(
          b,
          { actor: "scoped", credential, subject: northUser.subject },
          north,
          true,
          northSettings,
        );
        const families = await familySnapshot(lab);
        await guardedRequest(lab, b, credential, northSettings, north);
        stage = profile + " SSO session revocation";
        await authenticate(a, operator.credential, "operator", operatorSubject);
        const key = randomUUID();
        try {
          await a.call("revoke", { actor: "operator", target: credential.sessionId, key });
        } catch (error) {
          const decisions = (await auditEvents(lab, lab.users.operator.id, null))
            .filter((event) => event.action === "sessions.revoke")
            .slice(-2)
            .map((event) => event.outcome);
          if (
            decisions.every((value) =>
              ["requested", "allow", "deny", "unavailable"].includes(value),
            )
          )
            stage += " (audit " + decisions.join("/") + ")";
          stage += (await revocationReceipt(lab, key, credential.sessionId))
            ? " (receipt saved)"
            : " (receipt missing)";
          throw error;
        }
        // The first peer requests begin after the committed revoke response. There is no delay.
        const operation = await guardedRequest(
          lab,
          b,
          credential,
          northSettings,
          north,
          "unauthenticated",
        );
        await b.call("refresh", { credential }, "unauthenticated", northSettings);
        assert(
          await revocationReceipt(lab, key, credential.sessionId),
          "Session revocation receipt was not durable",
        );
        assertSameFamilies(families, await familySnapshot(lab));
        await can(b, southSession, south, true, { policies });
        if (profile === "browser") {
          record(
            "I6",
            "first-post-commit-request",
            "unauthenticated",
            ["causal-order", "no-wait", "no-protected-write"],
            operation,
            [key],
          );
          record(
            "I6",
            "refresh-after-cutoff",
            "unauthenticated",
            ["causal-order", "no-wait", "no-new-family"],
            key,
            [key],
          );
          record(
            "I6",
            "sibling-survival",
            "authorized",
            ["surviving-credential", "verified-scope"],
            key,
            [key],
          );
        }
      }

      stage = "revocation storage outage";
      await isolateRevocationStore(lab, b, northCredential, northSettings, north, record);
      await can(b, northSession, north, true, northSettings);

      stage = "qualify the SCIM cleanup operator under strict SSO";
      const managerSettings = {
        policies,
        directory: await observeDirectory(manager, manager.subject),
      };
      const managerCredential = await issue(
        lab,
        b,
        a,
        manager,
        north,
        managerSettings,
        "sign-in",
        "browser",
      );
      const managerSession = {
        actor: "directory-manager",
        subject: manager.subject,
        credential: managerCredential,
      };
      const turn = attempt(lab, "browser", { workspaceId: north, method: "sso", intent: "enroll" });
      const progress = await a.call("begin", { input: turn.input }, undefined, northSettings);
      const pending = await federationFinish(lab, a, b, northUser, north, northSettings, "enroll");

      stage = "SCIM historical activation replay after disable";
      await authenticate(b, northCredential, "pre-cutoff-north", northUser.subject, northSettings);
      await northUser.scim.disable(northUser.subject);
      await northUser.scim.observe(northUser.subject, (identity) => identity.active === false);
      const replay = (await northUser.scim.events(northUser.subject)).find(
        (event) => event.sequence === initialActivation.sequence,
      );
      assert.deepEqual(replay, initialActivation);
      const revokedSettings = {
        ...northSettings,
        directory: await observeDirectory(northUser, northUser.subject, replay),
      };
      assert.equal(revokedSettings.directory.state, "inactive");
      const unchanged = await recordCount(lab);
      // ZITADEL itself refuses this code, which was obtained before deactivation.
      await a.call("advance", pending, "unavailable", revokedSettings);
      assert.equal(await recordCount(lab), unchanged);
      assert.deepEqual(await memberOperations(lab, north, northUser.subject), completedGrant);

      stage = "durable SCIM denial and managed role cleanup";
      const reactivation = await cleanupDirectory(
        lab,
        a,
        b,
        northUser,
        managerSession,
        managerSettings,
        north,
      );
      await b.call(
        "authenticate",
        { actor: "disabled-north", credential: northCredential },
        "unauthenticated",
        revokedSettings,
      );
      await b.call("refresh", { credential: northCredential }, "unauthenticated", revokedSettings);
      await can(b, southSession, south, true, { policies });

      record(
        "I3",
        "scim-user-disable",
        "unauthenticated",
        ["old-session-refused", "sibling-directory-usable"],
        reactivation.revision.toString(),
      );
      record(
        "I3",
        "replay-stale-activation",
        "refused",
        ["no-resurrection"],
        "scim-" + replay.sequence,
      );
      stage = "approve a new SCIM generation without reinstating roles";
      await northUser.scim.activate(northUser.subject);
      await northUser.scim.observe(northUser.subject, (identity) => identity.active === true);
      const newActivation = await activationEvent(northUser, "user.reactivated");
      await b.call("directoryPrepare", reactivation);
      await a.call("directoryRelease", { ...reactivation, enrollments: [] });
      await b.call(
        "can",
        { actor: "pre-cutoff-north", workspace: north, permission },
        "unauthenticated",
        northSettings,
      );
      await b.call(
        "authenticate",
        { actor: "old-north", credential: northCredential },
        "unauthenticated",
        northSettings,
      );
      await b.call("refresh", { credential: northCredential }, "unauthenticated", northSettings);
      assert.deepEqual(await directRelations(lab, north, northUser.subject), []);

      const freshSettings = {
        ...northSettings,
        directory: await observeDirectory(northUser, northUser.subject, newActivation),
      };
      stage = "pre-cutoff login must not claim the new activation";
      const beforeClaim = await b.call("claimCount");
      const refusalCount = async () =>
        (await auditEvents(lab, northUser.subject, north)).filter(
          (event) => event.action === "enrollment.scim_only" && event.outcome === "deny",
        ).length;
      const beforeRefusal = await refusalCount();
      const held = await federationFinish(
        lab,
        a,
        b,
        northUser,
        north,
        freshSettings,
        "enroll",
        "browser",
        { turn, progress },
      );
      await b.call("advance", held, "unauthenticated", freshSettings);
      assert.deepEqual(await b.call("claimCount"), beforeClaim);
      assert.equal(await recordCount(lab), unchanged);
      assert.deepEqual(await memberOperations(lab, north, northUser.subject), completedGrant);
      assert.equal(await refusalCount(), beforeRefusal + 1);

      stage = "an external ID correction does not grant again under an old activation";
      const corrected = {
        ...northSettings,
        directory: { ...northSettings.directory, externalId: "corrected-employee" },
      };
      const replayCredential = await issue(
        lab,
        a,
        b,
        northUser,
        north,
        corrected,
        "enroll",
        "browser",
      );
      await can(
        b,
        { actor: "historical", subject: northUser.subject, credential: replayCredential },
        north,
        false,
        corrected,
      );
      assert.deepEqual(await directRelations(lab, north, northUser.subject), []);
      assert.deepEqual(await memberOperations(lab, north, northUser.subject), completedGrant);

      stage = "a role-policy edit does not grant again under an old activation";
      const changedPolicies = {
        ...policies,
        [north]: {
          ...policies[north],
          revision: "proof-v2",
          enrollment: { ...policies[north].enrollment, roles: [approver] },
        },
      };
      const changed = { ...freshSettings, policies: changedPolicies };
      await issue(
        lab,
        a,
        b,
        northUser,
        north,
        { ...corrected, policies: changedPolicies },
        "enroll",
        "browser",
        "conflict",
      );
      assert.deepEqual(await directRelations(lab, north, northUser.subject), []);

      if (protocol === "oidc") {
        stage = "changed SCIM mapping during a pending admission";
        const start = await federationFinish(lab, a, b, northUser, north, freshSettings, "enroll");
        const before = await b.call("claimCount");
        const families = await familySnapshot(lab);
        await b.call("advance", start, "unauthenticated", changed);
        assert.deepEqual(await b.call("claimCount"), before);
        assertSameFamilies(families, await familySnapshot(lab));
        assert.deepEqual(await directRelations(lab, north, northUser.subject), []);
        assert.deepEqual(await memberOperations(lab, north, northUser.subject), completedGrant);
        record(
          "I2",
          "enrollment-policy-change",
          "refused",
          ["current-policy", "no-stale-grant"],
          freshSettings.directory.activationId,
        );
      }
      stage = "new SCIM activation grants exactly the currently approved roles";
      const deletionCredential = await issue(
        lab,
        b,
        a,
        northUser,
        north,
        changed,
        "enroll",
        "browser",
      );
      const newRoles = ["member", lab.graph.expected.roles.approver.assignment].sort();
      assert.deepEqual(await directRelations(lab, north, northUser.subject), newRoles);
      const grants = await memberOperations(lab, north, northUser.subject);
      assert.equal(grants.length, 2);
      assert(grants.every(({ state, dispatches }) => state === "completed" && dispatches === 1));
      assert.deepEqual(grants.map(({ roles }) => roles[0]).sort(), [approver, viewer].sort());

      stage = "SCIM removal and surviving sibling";
      await northUser.scim.remove(northUser.subject);
      await waitFor(
        async () => (await northUser.scim.status(northUser.subject)) === 404,
        "SCIM removal",
        15_000,
      );
      const removed = await observeDirectory(northUser, northUser.subject, replay);
      assert(removed.state === "missing");
      assert.equal((await a.call("directoryObserve", reactivation)).state, "missing");
      await b.call(
        "authenticate",
        { actor: "removed-north", credential: deletionCredential },
        "unauthenticated",
        {
          ...northSettings,
          directory: removed,
        },
      );
      await b.call("refresh", { credential: deletionCredential }, "unauthenticated", {
        ...northSettings,
        directory: removed,
      });
      await can(a, southSession, south, true, { policies });
      assert.deepEqual(
        await directRelations(lab, north, northUser.subject),
        newRoles,
        "Identity refusal control requires the stale member tuple to remain",
      );
      assert.deepEqual(
        await directRelations(lab, south, southUser.subject),
        expectedRoles,
        "Unrelated directory grant changed",
      );
      record(
        "I3",
        "scim-user-remove",
        "unauthenticated",
        ["no-access", "sibling-directory-usable"],
        freshSettings.directory.activationId,
      );
      return {
        pair: pair.join("-"),
        scimProtocol: protocol,
        updatePreservedGrant: true,
        saml: "verified",
        oidc: "verified",
        scimAdmission: true,
        unmappedDenied: true,
        strictFallbacksDenied: true,
        scopedRevocation: clients,
        scimLifecycle: "disabled-removed",
      };
    },
    { ...lab.options, federationCallbackUri, identityFreshnessMs: 60000 },
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const processMode = args.includes("--process");
  const selections = args.filter((arg) => arg !== "--process");
  const pair = /^--pair=(ts|go)-(ts|go)$/.exec(selections[0] ?? "");
  assert(
    new Set(args).size === args.length &&
      (selections.length === 0 || (selections.length === 1 && pair)),
    "Usage: node tests/identity/enterprise/managed.mjs [--process] [--pair=ts-go]",
  );

  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(600_000)]);
  try {
    const observations = evidence();
    const result = await withEnterpriseTLS((tls) =>
      withIdentityLab(
        processMode,
        () => {},
        async (lab) => {
          stage = "runtime cutover";
          await activate(lab);
          await lab.sql.query(
            "CREATE TABLE public.enterprise_effects(operation uuid PRIMARY KEY, workspace text NOT NULL)",
          );
          stage = "live directory setup";
          return withEnterpriseDirectories(
            lab.stack,
            {
              keycloakHome: process.env.HEIMDALL_TEST_KEYCLOAK_HOME,
              network: processMode ? "process" : "docker",
              tls,
              signal,
            },
            async (fixture) => {
              const result = [];
              for (const languages of pair ? [pair.slice(1)] : matrix) {
                for (const protocol of ["saml", "oidc"]) {
                  result.push(
                    await managedEnterpriseLane(lab, languages, fixture, protocol, observations),
                  );
                }
              }
              return result;
            },
          );
        },
        { enterpriseDirectory: true, enterpriseCertificate: tls.ca, signal },
      ),
    );
    const expectedCount = pair ? (pair[1] === pair[2] ? 31 : 29) : 120;
    const count = observations.finish(process.env.HEIMDALL_ENTERPRISE_EVIDENCE, expectedCount);
    console.log(JSON.stringify({ enterpriseObservations: count }));
    console.log(JSON.stringify(result));
  } catch (error) {
    console.error("Managed enterprise probe failed during " + managedProbeDiagnostic(error));
    process.exitCode = 1;
  } finally {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
  }
}
