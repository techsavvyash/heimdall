import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { secret } from "../lab.mjs";
import { authenticate, counts, finish, positive } from "./callbacks.mjs";
import { signInAttempt } from "./device.mjs";

async function users(lab, email) {
  const { result } = await lab.f.api("POST", "/v2/users", {
    query: { limit: 100 },
    queries: [
      { organizationIdQuery: { organizationId: lab.f.organizationId } },
      ...(email
        ? [{ emailQuery: { emailAddress: email, method: "TEXT_QUERY_METHOD_EQUALS" } }]
        : []),
    ],
  });
  return result ?? [];
}

const snapshotGraph = async (lab) =>
  (await lab.graph.read()).map(({ key }) => JSON.stringify(key)).sort();

export async function enableRegistration(lab, origin) {
  const organizationId = lab.f.organizationId;
  const path = "/v2/settings/login?ctx.orgId=" + organizationId;
  const settings = await lab.f.api("GET", path, undefined, lab.stack.loginToken);
  if (settings.settings?.allowRegister !== true) {
    await lab.f.api("PUT", "/admin/v1/policies/login", {
      allowUsernamePassword: true,
      allowRegister: true,
      allowExternalIdp: true,
    });
  }
  return {
    ...lab.options,
    registration: { organizationId, verificationURL: origin + "/verify" },
    recovery: { organizationId, resetURL: origin + "/reset" },
  };
}

export async function disabled(lab, product, a, b, client, record) {
  const before = await counts(lab);
  const graph = await snapshotGraph(lab);
  const accounts = (await users(lab)).map((user) => user.userId).sort();
  const attempt = signInAttempt(client, "sign-in", "password");
  const prompt = await a.call("begin", { input: attempt.input });
  await product.screen(client.profile, prompt, attempt.binding, async (screen) => {
    assert.deepEqual(
      await screen.page.locator("form label").allTextContents(),
      ["Account", "Password"],
      "The product offered an unapproved sign-in, enrollment or recovery factor",
    );
    assert.deepEqual(
      await screen.page.getByRole("button").allTextContents(),
      ["Continue", "Cancel"],
      "The product offered an unapproved sign-in action",
    );
    await screen.submit(b, {}, { cancel: true });
  });

  // Send unsupported requests to the SDK directly, bypassing the product UI.
  // The second requests use an identifier accepted by the enabled-method control.
  for (const [intent, method] of [
    ["enroll", "register"],
    ["recover", "password"],
    ["enroll", "sms"],
    ["recover", "sms"],
    ["sign-in", "sms"],
    ["sign-in", "sso"],
  ]) {
    const denied = signInAttempt(client, intent, method);
    await a.call(
      "begin",
      {
        input: {
          ...denied.input,
          phone: "+12025550123",
          identifier: lab.users.operator.identifier,
        },
      },
      "forbidden",
    );
  }
  const crafted = await a.call("begin", { input: attempt.input });
  await b.call(
    "advance",
    {
      input: { ...attempt.binding, ref: crafted.ref, step: "registration", phone: "+12025550123" },
    },
    "unauthenticated",
  );
  await b.call(
    "advance",
    {
      input: {
        ...attempt.binding,
        ref: crafted.ref,
        step: "reset_password",
        identifier: lab.users.operator.identifier,
        code: "000000",
        password: "Refused-Test1!" + secret(),
      },
    },
    "unauthenticated",
  );
  await b.call("advance", { input: { ...attempt.binding, ref: crafted.ref, step: "cancel" } });
  assert.deepEqual(await counts(lab), before, "Disabled factor changed durable state");
  assert(
    JSON.stringify((await users(lab)).map((user) => user.userId).sort()) ===
      JSON.stringify(accounts),
    "Disabled enrollment or recovery changed the issuer user directory",
  );
  assert.deepEqual(
    await snapshotGraph(lab),
    graph,
    "Disabled enrollment changed the authorization graph",
  );
  const details = { operationId: crafted.ref };
  record?.(
    "I7",
    "disabled-method-enrollment",
    client.profile,
    "refused",
    ["not-offered", "no-session", "no-account", "no-grant"],
    details,
  );
  record?.(
    "I7",
    "disabled-method-recovery",
    client.profile,
    "refused",
    ["not-offered", "no-session", "no-recovery-bypass"],
    details,
  );
  if (client.profile === "browser")
    record?.("I7", "sms-unavailable", "sms-disabled", "refused", ["not-offered", "no-session"], {
      operationId: prompt.ref,
    });
}

async function findHuman(lab, email) {
  for (let i = 0; i < 40; i++) {
    const result = await users(lab, email);
    if (result.length > 0) {
      assert.equal(
        result.length,
        1,
        "Public registration did not create exactly one issuer account",
      );
      return result[0];
    }
    await delay(100);
  }
  throw new Error("Issuer account projection did not observe registration");
}

async function rejectPassword(lab, product, a, b, client, settings, identifier, password) {
  const before = await counts(lab);
  const attempt = signInAttempt(client, "sign-in", "password");
  const prompt = await a.call("begin", { input: attempt.input }, undefined, settings);
  await product.screen(client.profile, prompt, attempt.binding, async (screen) => {
    await screen.submit(
      b,
      { Account: identifier, Password: password },
      { expected: "unauthenticated", settings },
    );
    assert.equal(await screen.page.locator("h1").textContent(), "Request refused");
  });
  assert.deepEqual(await counts(lab), before, "Refused password produced a durable session");
}

const publicSettings = {
  policy: {
    revision: "public-email",
    methods: ["password"],
    enrollment: { kind: "public" },
    allowRegistration: true,
    allowRecovery: true,
  },
};

export async function phoneEnrollment(lab, a, b, client, record) {
  const before = await counts(lab);
  const graph = await snapshotGraph(lab);
  const accounts = (await users(lab)).map((user) => user.userId).sort();
  const phoneOnly = signInAttempt(client, "enroll", "register");
  const prompt = await a.call("begin", { input: phoneOnly.input }, undefined, publicSettings);
  assert.equal(prompt.step, "registration");
  await b.call(
    "advance",
    {
      input: {
        ...phoneOnly.binding,
        ref: prompt.ref,
        step: "registration",
        phone: "+12025550123",
        givenName: "Ledger",
        familyName: "Fixture",
        password: "No-Phone-Enrollment1!" + secret(),
      },
    },
    "unauthenticated",
    publicSettings,
  );
  assert(
    JSON.stringify((await users(lab)).map((user) => user.userId).sort()) ===
      JSON.stringify(accounts),
    "Phone-only enrollment created an account while email registration was enabled",
  );
  assert.deepEqual(await counts(lab), before, "Phone-only enrollment changed durable state");
  assert.deepEqual(
    await snapshotGraph(lab),
    graph,
    "Phone-only enrollment changed the authorization graph",
  );
  record?.(
    "I7",
    "phone-only-enrollment",
    client.profile,
    "refused",
    ["no-session", "no-account", "no-grant"],
    { operationId: prompt.ref },
  );
}

// Use the disposable issuer admin's returnCode API as a private delivery control.
// The actual product screens send and verify each new provider-generated code.
export async function emailAccount(lab, product, a, b, workspace, record) {
  const client = lab.options.clients.find(({ profile }) => profile === "browser");
  const settings = publicSettings;
  for (const registrationClient of lab.options.clients)
    await phoneEnrollment(lab, a, b, registrationClient);

  const before = await counts(lab);
  const graph = await snapshotGraph(lab);
  const email = "signup-" + randomUUID() + "@example.invalid";
  const password = "Signup-Test1!" + secret();
  const attempt = signInAttempt(client, "enroll", "register");
  const start = await a.call("begin", { input: attempt.input }, undefined, settings);
  assert.equal(start.step, "registration");
  const { account, credential } = await product.screen(
    client.profile,
    start,
    attempt.binding,
    async (screen) => {
      const verify = await screen.submit(
        b,
        {
          Email: email,
          "Given name": "Ledger",
          "Family name": "Fixture",
          Password: password,
        },
        { settings },
      );
      assert.equal(verify.step, "verify_email");
      const account = await findHuman(lab, email);
      assert(account.human.email.isVerified !== true, "New account skipped email verification");

      // Attempt independent sign-in while the original registration screen stays open.
      const login = signInAttempt(client, "sign-in", "password");
      const prompt = await b.call("begin", { input: login.input }, undefined, settings);
      await a.call(
        "advance",
        {
          input: {
            ...login.binding,
            ref: prompt.ref,
            step: "password",
            identifier: account.preferredLoginName,
            password,
          },
        },
        "unauthenticated",
        settings,
      );
      assert.deepEqual(await counts(lab), before, "Unverified signup produced a durable session");

      const { verificationCode } = await lab.f.api(
        "POST",
        "/v2/users/" + account.userId + "/email/send",
        { returnCode: {} },
      );
      assert(verificationCode, "No issuer email verification proof");
      const redirect = await screen.submit(
        a,
        {
          "Email verification code": verificationCode,
          Password: password,
        },
        { settings },
      );
      const credential = await finish(lab, b, screen, attempt, redirect, client, settings);
      return { account, credential };
    },
  );
  const confirmed = await lab.f.api("GET", "/v2/users/" + account.userId);
  assert(
    confirmed.user.human.email.isVerified === true,
    "Issuer did not confirm email verification",
  );
  const user = { id: account.userId, identifier: account.preferredLoginName };
  await authenticate(lab, a, credential, user, "public-account");
  assert.deepEqual(
    await a.call("can", { workspace, actor: "public-account", permission: "invoice.read" }),
    {
      allowed: false,
    },
  );
  assert.deepEqual(
    await snapshotGraph(lab),
    graph,
    "Public registration implicitly changed workspace grants",
  );
  const { rows } = await lab.sql.query(`
    SELECT event.event->>'payload' AS payload
      FROM heimdall.audit_decisions decision
      JOIN heimdall.audit_events event ON event.event_id=decision.terminal_event_id
        AND event.product_id=decision.product_id AND event.environment=decision.environment
      JOIN heimdall.audit_deliveries delivery ON delivery.event_id=event.event_id
        AND delivery.product_id=event.product_id AND delivery.environment=event.environment
     WHERE decision.resolution='completed' AND delivery.sink_id='siem' AND event.event->>'format'='ha1'
  `);
  const eligible = rows
    .map(({ payload }) => JSON.parse(Buffer.from(payload, "base64url").toString("utf8")))
    .filter(
      (event) =>
        event.actor?.subject === user.id &&
        event.action === "enrollment.public" &&
        event.outcome === "allow",
    );
  assert.equal(eligible.length, 1, "Missing durable public enrollment decision");
  record?.(
    "I2",
    "public-admission",
    "public",
    "enrolled",
    ["verified-identity", "no-implicit-workspace-grant"],
    {
      workspace,
      operationId: start.ref,
      receiptIds: eligible.map(({ eventId }) => eventId),
    },
  );

  const recoveryBaseline = await counts(lab);
  const recovery = signInAttempt(client, "recover", "password");
  const prompt = await b.call("begin", { input: recovery.input }, undefined, settings);
  assert.equal(prompt.step, "recovery");
  const replacement = "Reset-Test1!" + secret();
  await product.screen(client.profile, prompt, recovery.binding, async (screen) => {
    const reset = await screen.submit(a, { Account: email }, { settings });
    assert.equal(reset.step, "reset_password");
    const reply = await lab.f.api("POST", "/v2/users/" + account.userId + "/password_reset", {
      returnCode: {},
    });
    assert(reply.verificationCode, "No issuer password recovery proof");
    const recovered = await screen.submit(
      b,
      {
        "Password reset code": reply.verificationCode,
        "New password": replacement,
      },
      { settings },
    );
    assert.equal(recovered.kind, "recovered");
    assert.equal(await screen.page.locator("h1").textContent(), "Password changed");
  });
  assert.deepEqual(
    await counts(lab),
    recoveryBaseline,
    "Password recovery minted a session or grant",
  );
  await rejectPassword(lab, product, b, a, client, settings, user.identifier, password);
  await positive(lab, product, b, a, client, settings, { ...user, password: replacement });
}
