import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { expectOAuthFailure } from "../../issuer/provider.mjs";
import { secret } from "../lab.mjs";
import { sha256, signInAttempt } from "./device.mjs";

export async function counts(lab) {
  const { rows } = await lab.sql.query(`
    SELECT
      (SELECT count(*)::int FROM heimdall_bindings.families) AS families,
      (SELECT count(*)::int FROM heimdall_bindings.session_records) AS sessions,
      (SELECT count(*)::int FROM heimdall_bindings.session_events WHERE event_type='issue') AS issued,
      (SELECT count(*)::int FROM heimdall_managed.membership_candidates) AS members,
      (SELECT count(*)::int FROM heimdall_managed.operations) AS operations
  `);
  return rows[0];
}

export async function authenticate(lab, worker, credential, user, actor = "operator") {
  const result = await worker.call("authenticate", { actor, credential });
  assert(
    result.subject === user.id &&
      result.issuer === lab.stack.issuer &&
      result.clientId === credential.clientId &&
      result.kind === "human",
    "The returned session did not identify the expected principal and registered client",
  );
}

export async function finish(lab, worker, screen, attempt, redirect, client, settings) {
  const before = await counts(lab);
  const result = await worker.call("advance", attempt.finish(redirect), undefined, settings);
  assert.equal(result.kind, "completed", "Callback did not issue an active session");
  const credential = result.session;
  assert.deepEqual(Object.keys(credential).sort(), [
    "clientId",
    "expiresAt",
    "handle",
    "sessionId",
  ]);
  assert(
    credential.clientId === client.clientId &&
      /^[A-Za-z0-9_-]{43}$/.test(credential.handle) &&
      typeof credential.sessionId === "string" &&
      credential.expiresAt > Date.now(),
    "Unexpected bound session handle",
  );
  await screen.assertPrivate(credential.handle);
  const { rows } = await lab.sql.query(
    `SELECT family.client_id, family.revision::int AS revision,
            family.refresh_digest IS NOT NULL AS refresh_bound,
            family.handle = $2 AS handle_protected,
            records.closed_at IS NULL AS active
       FROM heimdall_bindings.families family JOIN heimdall_bindings.session_records records
       USING (scope, family_id)
      WHERE family.family_id=$1`,
    [credential.sessionId, sha256(Buffer.from(credential.handle, "base64url")).digest("hex")],
  );
  assert(
    rows.length === 1 &&
      rows[0].client_id === client.clientId &&
      rows[0].revision === 1 &&
      rows[0].refresh_bound &&
      rows[0].handle_protected &&
      rows[0].active,
    "Expected one durable session record with a protected bound refresh",
  );
  assert.deepEqual(await counts(lab), {
    ...before,
    families: before.families + 1,
    sessions: before.sessions + 1,
    issued: before.issued + 1,
  });
  return credential;
}

async function passwordScreen(lab, product, a, b, client, settings, user, outcome) {
  const attempt = signInAttempt(client, "sign-in", "password");
  const prompt = await a.call("begin", { input: attempt.input }, undefined, settings);
  assert.equal(prompt.step, "password");
  return product.screen(client.profile, prompt, attempt.binding, async (screen) => {
    assert.equal(await screen.page.locator("h1").textContent(), "Sign in to the Ledger");
    const redirect = await screen.submit(
      b,
      { Account: user.identifier, Password: user.password },
      { settings },
    );
    assert(redirect?.callback, "Missing actual browser callback");
    await attempt.assertPrivate(screen, lab);
    return outcome(screen, attempt, redirect);
  });
}

export async function positive(lab, product, a, b, client, settings, user = lab.users.operator) {
  return passwordScreen(
    lab,
    product,
    a,
    b,
    client,
    settings,
    user,
    async (screen, attempt, redirect) => {
      const other = lab.options.clients.find(({ clientId }) => clientId !== client.clientId);
      const before = await counts(lab);
      for (const altered of [{ clientId: other.clientId }, { browserBinding: secret() }]) {
        await b.call("advance", attempt.finish(redirect, altered), "unauthenticated", settings);
      }
      assert.deepEqual(
        await counts(lab),
        before,
        "Cross-client or cross-browser callback issued a session",
      );
      const credential = await finish(lab, a, screen, attempt, redirect, client, settings);
      await authenticate(lab, b, credential, user);
      const issued = await counts(lab);
      await b.call("advance", attempt.finish(redirect), "unauthenticated", settings);
      assert.deepEqual(await counts(lab), issued, "Callback replay changed durable state");
      return credential;
    },
  );
}

export async function negativeCallbacks(lab, product, a, b, client) {
  const before = await counts(lab);
  const user = lab.users.reader;
  const tests = [
    (callback) => {
      callback.searchParams.set("state", secret());
      return { callbackUrl: callback.href };
    },
  ];
  if (client.profile !== "browser") {
    tests.push(
      () => ({ verifier: secret() }),
      (callback) => {
        callback.pathname += "-wrong";
        return { callbackUrl: callback.href };
      },
    );
  }
  for (const modify of tests) {
    await passwordScreen(
      lab,
      product,
      a,
      b,
      client,
      undefined,
      user,
      async (_screen, attempt, redirect) => {
        const altered = modify(new URL(redirect.callback));
        await a.call("advance", attempt.finish(redirect, altered), "unauthenticated");
        assert.deepEqual(await counts(lab), before, "Rejected callback produced a durable session");
        if (altered.verifier) {
          // Bypass the SDK verifier check against the same real authorization code.
          // Using the challenge itself would verify a plain challenge. S256 must reject it.
          const code = new URL(redirect.callback).searchParams.get("code");
          const denied = await lab.f.exchange(
            { code, redirectUri: client.redirectUri, verifier: attempt.input.codeChallenge },
            lab.f[client.profile],
          );
          expectOAuthFailure(denied, "Issuer PKCE control");
        }
      },
    );
  }

  // The browser's cancel action deletes the flow reference and refuses its later use.
  const attempt = signInAttempt(client, "sign-in", "password");
  const input = { input: attempt.input };
  const prompt = await a.call("begin", input);
  await product.screen(client.profile, prompt, attempt.binding, async (screen) => {
    const cancelled = await screen.submit(b, {}, { cancel: true });
    assert.equal(cancelled.kind, "cancelled");
    assert.equal(await screen.page.locator("h1").textContent(), "Sign-in cancelled");
  });
  await a.call(
    "advance",
    {
      input: {
        ...attempt.binding,
        ref: prompt.ref,
        step: "password",
        identifier: user.identifier,
        password: user.password,
      },
    },
    "unauthenticated",
  );
  const { rowCount } = await lab.sql.query(
    "SELECT 1 FROM heimdall_sign_in.steps WHERE reference=$1",
    [sha256(Buffer.from(prompt.ref, "base64url")).digest("hex")],
  );
  assert.equal(rowCount, 0, "Cancelled flow was still stored");
  assert.deepEqual(await counts(lab), before, "Cancellation changed durable session state");
}

export async function expiry(lab, product, a, b) {
  const before = await counts(lab);
  const pending = [];
  for (const client of lab.options.clients) {
    const attempt = signInAttempt(client, "sign-in", "password");
    const prompt = await a.call("begin", { input: attempt.input });
    const { rows } = await lab.sql.query(
      "SELECT expires_at, claimed FROM heimdall_sign_in.steps WHERE reference=$1",
      [sha256(Buffer.from(prompt.ref, "base64url")).digest("hex")],
    );
    assert(
      rows.length === 1 && Number(rows[0].expires_at) === prompt.expiresAt && !rows[0].claimed,
      "Expiry must be based on an actual unclaimed durable login step",
    );
    pending.push({ client, attempt, prompt });
  }
  await delay(Math.max(...pending.map(({ prompt }) => prompt.expiresAt)) - Date.now() + 100);
  for (const { client, attempt, prompt } of pending) {
    const user = lab.users.operator;
    await product.screen(client.profile, prompt, attempt.binding, async (screen) => {
      await screen.submit(
        b,
        { Account: user.identifier, Password: user.password },
        {
          expected: "unauthenticated",
        },
      );
      assert.equal(await screen.page.locator("h1").textContent(), "Request refused");
    });
  }
  assert.deepEqual(await counts(lab), before, "Expired flow changed durable session state");
}
