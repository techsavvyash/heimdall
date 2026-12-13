import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { expectOAuthFailure } from "./provider.mjs";

export async function probeHumans(fixture) {
  const {
    authorize,
    createSession,
    deleteSession,
    exchange,
    human,
    introspect,
    native,
    project,
    refresh,
    unrelated,
    verifiedJWT,
    web,
  } = fixture;
  const primary = await human("primary");
  const sibling = await human("sibling");
  assert(primary.id !== sibling.id, "Expected independent human subjects");
  const replaySession = await createSession(primary);
  const revokedSession = await createSession(primary);
  const siblingSession = await createSession(sibling);

  async function assertActive(tokens, client, user, label) {
    const result = await introspect(tokens.access_token);
    assert(
      result.active === true &&
        result.sub === user.id &&
        result.client_id === client.clientId &&
        [result.aud].flat().includes(project),
      `${label}: unexpected subject, client, audience or activity`,
    );
    assert(
      !Object.hasOwn(result, "sid") && !Object.hasOwn(result, "session_id"),
      "Unexpected introspection session field",
    );
    verifiedJWT(tokens.access_token, user.id, project);
  }

  async function newTokens(client, session, user, replay = false) {
    const attempt = await authorize(client, session);
    const { status, body } = await exchange(attempt, client);
    assert.equal(status, 200, `${client.name}: code exchange failed`);
    assert(
      typeof body.refresh_token === "string" && body.refresh_token.length > 0,
      "Missing refresh token",
    );
    const { payload } = verifiedJWT(body.id_token, user.id, client.clientId);
    assert(
      payload.nonce === attempt.nonce && payload.sid === session.sessionId,
      "ID token binding mismatch",
    );
    await assertActive(body, client, user, "Code exchange");
    const otherAudience = await introspect(body.access_token, unrelated);
    assert(otherAudience.active === false, "Unrelated project introspected an active human token");
    if (replay)
      expectOAuthFailure(
        await exchange(attempt, client),
        "Authorization code replay",
        "invalid_request",
      );
    return body;
  }

  async function rotate(previous, client, user) {
    const { status, body } = await refresh(previous.refresh_token, client);
    assert.equal(status, 200, `${client.name}: refresh failed`);
    assert(
      typeof body.refresh_token === "string" &&
        body.refresh_token.length > 0 &&
        body.refresh_token !== previous.refresh_token,
      "Expected refresh token rotation",
    );
    await assertActive(body, client, user, "Refreshed access token");
    return body;
  }

  for (const [client, other] of [
    [web, native],
    [native, web],
  ]) {
    const wrongClient = await authorize(client, replaySession);
    expectOAuthFailure(
      await exchange(wrongClient, other),
      "Authorization code used by wrong client",
      "invalid_client",
    );

    const wrongVerifier = await authorize(client, replaySession);
    expectOAuthFailure(
      await exchange({ ...wrongVerifier, verifier: randomBytes(32).toString("base64url") }, client),
      "Incorrect S256 verifier",
    );

    const wrongRedirect = await authorize(client, replaySession);
    expectOAuthFailure(
      await exchange({ ...wrongRedirect, redirectUri: other.redirectUri }, client),
      "Wrong callback binding",
    );

    const initial = await newTokens(client, replaySession, primary, true);
    await rotate(initial, client, primary);
    expectOAuthFailure(
      await refresh(initial.refresh_token, client),
      "Refresh token replay",
      "invalid_request",
    );

    const wrongRefreshClient = await newTokens(client, replaySession, primary);
    expectOAuthFailure(
      await refresh(wrongRefreshClient.refresh_token, other),
      "Refresh by wrong client",
      "invalid_client",
    );
  }

  // Keep a separate provider session and fresh token families so refresh replay cannot
  // invalidate or otherwise influence the session-deletion observation.
  const beforeDeletion = [];
  for (const client of [web, native]) {
    const initial = await newTokens(client, revokedSession, primary);
    beforeDeletion.push({ client, tokens: await rotate(initial, client, primary) });
  }
  const siblingTokens = await newTokens(web, siblingSession, sibling);
  await deleteSession(revokedSession);
  for (const { client, tokens } of beforeDeletion) {
    const result = await introspect(tokens.access_token);
    assert(result.active === false, "Deleted session left its previous access token active");
    await rotate(tokens, client, primary);
  }
  await assertActive(siblingTokens, web, sibling, "Independent subject after deletion");
  await rotate(siblingTokens, web, sibling);

  return {
    clients: ["confidential web", "public native"],
    distinctClientsSharedProjectAudience: true,
    signedIdTokenBoundToNonceAndSession: true,
    signedAccessTokenSubjectAndAudience: true,
    wrongClientCodeRejected: true,
    wrongVerifierRejected: true,
    wrongRedirectRejected: true,
    codeReplayRejected: true,
    wrongClientRefreshRejected: true,
    refreshRotated: true,
    refreshReplayRejected: true,
    unrelatedProjectIntrospectionActive: false,
    sessionIdInIntrospection: false,
    deletedProviderSession: {
      oldAccessTokensActive: false,
      latestRefreshTokensStillIssuedActiveAccess: true,
      independentSubjectAccessAndRefreshSurvived: true,
    },
  };
}
