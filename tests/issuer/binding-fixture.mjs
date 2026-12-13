import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { machineCredentials } from "./machines.mjs";
import { createFixture } from "./provider.mjs";

function readHandle(handles, handle, label) {
  const value = handles.get(handle);
  assert(value, `Unknown issuer fixture ${label}`);
  return value;
}

function fixtureName(label) {
  assert(
    typeof label === "string" && /^[a-z][a-z0-9-]{0,39}$/.test(label),
    "Expected a lowercase fixture label",
  );
  return `${label}-${randomUUID()}`;
}

export async function createBindingFixture(stack) {
  const { issuer } = stack;
  const url = new URL(issuer);
  assert(
    url.origin === issuer &&
      ["http:", "https:"].includes(url.protocol) &&
      ["127.0.0.1", "localhost"].includes(url.hostname),
    "Binding fixture requires a loopback issuer origin",
  );
  const fixture = await createFixture(stack);
  const machines = machineCredentials(fixture, issuer);
  const audience = fixture.project;
  const clients = new Map([fixture.web, fixture.native].map((client) => [client.clientId, client]));
  const humans = new WeakMap();
  const logins = new WeakMap();
  const keys = new WeakMap();

  async function verifyAccess({
    kind,
    clientId,
    subject,
    source,
    proof,
    accessToken,
    flowDigest,
    keyId,
  }) {
    const { payload } = fixture.verifiedJWT(accessToken, subject, audience);
    const status = await fixture.introspect(accessToken);
    const tokenAudience = [payload.aud].flat();
    const introspectedAudience = [status.aud].flat();
    const expiresAt = payload.exp * 1_000;
    assert(
      status.active === true &&
        status.iss === issuer &&
        status.sub === subject &&
        status.exp === payload.exp &&
        Number.isSafeInteger(expiresAt) &&
        expiresAt > Date.now() &&
        introspectedAudience.includes(audience) &&
        tokenAudience.every(
          (value) =>
            typeof value === "string" && value.length > 0 && introspectedAudience.includes(value),
        ),
      "Issuer fixture access evidence did not match the signed claims",
    );
    if (kind === "human") {
      assert(
        payload.client_id === clientId && status.client_id === clientId,
        "Issuer fixture access evidence reported an unexpected client",
      );
    }
    return Object.freeze({
      kind,
      issuer,
      subject,
      audience: Object.freeze(tokenAudience),
      clientId,
      active: true,
      expiresAt,
      source,
      ...(flowDigest ? { flowDigest } : {}),
      ...(keyId ? { keyId } : {}),
      proofId: createHash("sha256").update(proof).digest("hex"),
    });
  }

  async function human(label) {
    const user = await fixture.human(fixtureName(label));
    const handle = Object.freeze({ subject: user.id });
    humans.set(handle, user);
    return handle;
  }

  async function humanLogin(body, state, source, proof) {
    assert(
      typeof body.refresh_token === "string" &&
        body.refresh_token.length > 0 &&
        body.refresh_token !== proof,
      "Issuer fixture did not supply a fresh refresh token",
    );
    const { user, session, client } = state;
    const accessToken = body.access_token;
    const evidence = await verifyAccess({
      kind: "human",
      ...(source === "authorization_code" ? { flowDigest: state.nonce } : {}),
      clientId: client.clientId,
      subject: user.id,
      source,
      proof,
      accessToken,
    });
    const result = Object.freeze({
      evidence,
      refreshToken: body.refresh_token,
      accessToken,
      session: Object.freeze({ sessionId: session.sessionId }),
    });
    logins.set(result, state);
    return result;
  }

  async function login(handle, clientId, flowDigest) {
    const user = readHandle(humans, handle, "human");
    const client = clients.get(clientId);
    assert(client, "Unknown issuer fixture client");
    const session = await fixture.createSession(user);
    const attempt = await fixture.authorize(client, session, flowDigest);
    const { status, body } = await fixture.exchange(attempt, client);
    assert.equal(status, 200, "Issuer fixture code exchange failed");
    const { payload } = fixture.verifiedJWT(body.id_token, user.id, client.clientId);
    assert(
      payload.nonce === attempt.nonce && payload.sid === session.sessionId,
      "Issuer fixture ID token did not match the login session",
    );
    return humanLogin(
      body,
      { user, session, client, nonce: payload.nonce },
      "authorization_code",
      attempt.code,
    );
  }

  async function refresh(previous) {
    const state = readHandle(logins, previous, "login");
    const { refreshToken } = previous;
    const { status, body } = await fixture.refresh(refreshToken, state.client);
    assert.equal(status, 200, "Issuer fixture refresh failed");
    return humanLogin(body, state, "refresh", refreshToken);
  }

  async function retireSession(previous) {
    const { session } = readHandle(logins, previous, "login");
    await fixture.deleteSession(session);
  }

  async function machine(label) {
    const subject = await machines.machine(fixtureName(label));
    const key = await machines.addKey(subject);
    const handle = Object.freeze({ subject, keyId: key.keyId });
    keys.set(handle, key);
    return handle;
  }

  async function extraKey(handle) {
    const previous = readHandle(keys, handle, "machine");
    const key = await machines.addKey(previous.subject);
    const second = Object.freeze({ subject: key.subject, keyId: key.keyId });
    keys.set(second, key);
    return second;
  }
  async function mint(handle, flowDigest) {
    const key = readHandle(keys, handle, "machine");
    const assertion = machines.signedAssertion(key, { jti: flowDigest });
    const { status, body } = await machines.mint(assertion);
    assert.equal(status, 200, "Issuer fixture machine grant failed");
    assert(!body.refresh_token, "Issuer fixture machine grant returned a refresh token");
    const accessToken = body.access_token;
    const evidence = await verifyAccess({
      kind: "machine",
      flowDigest,
      keyId: key.keyId,
      // The machine subject identifies the credential issuer, independent of the application.
      clientId: key.subject,
      subject: key.subject,
      source: "machine_assertion",
      proof: assertion,
      accessToken,
    });
    return Object.freeze({ evidence, accessToken });
  }

  async function deleteKey(handle) {
    await machines.deleteKey(readHandle(keys, handle, "machine"));
  }

  return Object.freeze({
    issuer,
    audience,
    web: fixture.web.clientId,
    native: fixture.native.clientId,
    human,
    login,
    refresh,
    retireSession,
    machine,
    extraKey,
    mint,
    deleteKey,
    introspect: (accessToken) => fixture.introspect(accessToken),
  });
}
