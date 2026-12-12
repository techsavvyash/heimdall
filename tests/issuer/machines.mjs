import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { awaitCreatedKey } from "./provisioning.mjs";
import { audienceScope, expectOAuthFailure } from "./provider.mjs";

const b64json = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");

export function machineCredentials({ api, grant, organizationId, project }, issuer) {
  async function machine(name) {
    const { id } = await api("POST", "/v2/users/new", {
      organizationId,
      username: name,
      machine: { name, accessTokenType: "ACCESS_TOKEN_TYPE_JWT" },
    });
    assert(id, "Expected a machine subject");
    return id;
  }

  async function addKey(subject) {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const { keyId } = await api("POST", `/v2/users/${subject}/keys`, {
      expirationDate: new Date(Date.now() + 3_600_000).toISOString(),
      publicKey: Buffer.from(publicKey.export({ type: "spki", format: "pem" })).toString("base64"),
    });
    assert(keyId, "Expected a registered signing key");
    await awaitCreatedKey(
      () =>
        api("POST", "/v2/users/keys/search", {
          pagination: { limit: 2 },
          filters: [{ keyIdFilter: { id: keyId } }],
        }),
      { id: keyId, userId: subject, organizationId },
    );
    return { subject, keyId, privateKey };
  }

  function signedAssertion(
    key,
    { subject = key.subject, kid = key.keyId, jti = randomUUID() } = {},
  ) {
    const now = Math.floor(Date.now() / 1000);
    const header = b64json({ alg: "RS256", typ: "JWT", kid });
    const payload = b64json({
      iss: subject,
      sub: subject,
      aud: [issuer],
      iat: now,
      exp: now + 60,
      jti,
    });
    const input = `${header}.${payload}`;
    return `${input}.${sign("RSA-SHA256", Buffer.from(input), key.privateKey).toString("base64url")}`;
  }

  const mint = (assertion) =>
    grant({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
      scope: `openid ${audienceScope(project)}`,
    });

  const deleteKey = ({ subject, keyId }) => api("DELETE", `/v2/users/${subject}/keys/${keyId}`);

  return { machine, addKey, signedAssertion, mint, deleteKey };
}

export async function probeMachines(fixture, issuer) {
  const { api, introspect, project, unrelated, verifiedJWT } = fixture;
  const { machine, addKey, signedAssertion, mint, deleteKey } = machineCredentials(fixture, issuer);
  const primary = await machine("primary-machine");
  const sibling = await machine("sibling-machine");
  assert(primary !== sibling, "Expected independent machine subjects");
  const keyA = await addKey(primary);
  const keyB = await addKey(primary);
  const keyC = await addKey(sibling);
  const keyIds = [keyA, keyB, keyC].map(({ keyId }) => keyId);
  assert.equal(new Set(keyIds).size, keyIds.length, "Expected three independent assertion keys");

  async function activeToken(key, assertion = signedAssertion(key)) {
    const { status, body } = await mint(assertion);
    assert.equal(status, 200, "Signed machine assertion failed");
    assert(!body.refresh_token, "Unexpected refresh token for machine assertion");
    const token = body.access_token;
    const { header, payload } = verifiedJWT(token, key.subject, project);
    const result = await introspect(token);
    assert(
      result.active === true && result.sub === key.subject && [result.aud].flat().includes(project),
      "Machine introspection reported unexpected subject, audience or activity",
    );
    const observed = JSON.stringify([header, payload, result]);
    assert(
      keyIds.every((id) => !observed.includes(JSON.stringify(id))),
      "Provider exposed a machine assertion key ID",
    );
    const outside = await introspect(token, unrelated);
    assert(outside.active === false, "Unrelated project introspected an active machine token");
    return { token, result, payload };
  }

  // The first negative changes only the key used to sign. The second changes
  // the claimed subject while it keeps the original key ID and signature key.
  expectOAuthFailure(
    await mint(signedAssertion(keyB, { kid: keyA.keyId })),
    "Wrong assertion signing key",
  );
  expectOAuthFailure(
    await mint(signedAssertion(keyA, { subject: sibling })),
    "Assertion for another machine",
  );

  const assertion = signedAssertion(keyA);
  const first = await activeToken(keyA, assertion);
  const second = await activeToken(keyB);
  const independent = await activeToken(keyC);
  const replay = await activeToken(keyA, assertion);
  assert(first.token !== replay.token, "Expected a new access token for the repeated assertion");

  await deleteKey(keyA);
  let removedKeyGrant = await mint(signedAssertion(keyA));
  const firstGrantAfterKeyRemoval = removedKeyGrant.status;
  const primaryTokens = [first.token, second.token, replay.token];
  const projectionDeadline = Date.now() + 5_000;
  while (removedKeyGrant.status === 200) {
    // Authorization-key lookup uses a projection. Preserve any token issued
    // after the deletion response so account disablement also checks it.
    assert(typeof removedKeyGrant.body.access_token === "string", "Expected a minted access token");
    primaryTokens.push(removedKeyGrant.body.access_token);
    assert(Date.now() < projectionDeadline, "Deleted key kept issuing for more than five seconds");
    await delay(100);
    removedKeyGrant = await mint(signedAssertion(keyA));
  }
  expectOAuthFailure(removedKeyGrant, "Deleted key assertion");
  for (const token of [...primaryTokens, independent.token]) {
    assert(
      (await introspect(token)).active === true,
      "Key removal deactivated an issued access token",
    );
  }
  primaryTokens.push((await activeToken(keyB)).token);

  await api("POST", `/v2/users/${primary}/deactivate`, {});
  for (const token of primaryTokens) {
    assert((await introspect(token)).active === false, "Disabled machine has active access tokens");
  }
  expectOAuthFailure(
    await mint(signedAssertion(keyB)),
    "Disabled machine assertion",
    "invalid_request",
  );
  assert(
    (await introspect(independent.token)).active === true,
    "Independent machine lost its issued token",
  );
  await activeToken(keyC);

  return {
    firstGrantAfterKeyRemoval,
    distinctMachineSubjects: true,
    twoSigningKeysOnOneMachine: true,
    wrongSignatureRejected: true,
    swappedSubjectRejected: true,
    unrelatedProjectIntrospectionActive: false,
    repeatedSignedAssertionIssuedDistinctActiveAccess: true,
    assertionKeyIdInAccessTokenOrIntrospection: false,
    accessTokenFieldNames: Object.keys(first.payload).sort(),
    introspectionFieldNames: Object.keys(first.result).sort(),
    removedAssertionKey: {
      newIssuanceEventuallyRejected: true,
      previouslyIssuedAccessTokensStillActive: true,
      siblingKeyCanIssue: true,
    },
    disabledMachine: {
      allItsPreviouslyIssuedAccessTokensActive: false,
      newIssuanceRejected: true,
      independentMachineAccessAndIssuanceSurvived: true,
    },
  };
}
