// Provider qualification using only known credentials minted by the disposable issuer.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { createFixture } from "../issuer/provider.mjs";
import { withIssuer } from "../issuer/stack.mjs";

const oauthErrors = [
  "invalid_request",
  "invalid_grant",
  "invalid_client",
  "unsupported_token_type",
];

const refusedRefresh = "400/invalid_request";
let stage = "issuer startup";

function observe(actual, expected) {
  console.log(stage + " " + JSON.stringify(actual));
  assert.deepEqual(actual, expected, "Pinned provider behavior changed");
}

function form(endpoint, fields, client) {
  const body = new URLSearchParams(fields);
  const headers = {};
  if (client?.clientSecret) {
    headers.authorization =
      "Basic " + Buffer.from(client.clientId + ":" + client.clientSecret).toString("base64");
  } else if (client) {
    body.set("client_id", client.clientId);
  }
  return fetch(endpoint, {
    method: "POST",
    headers,
    body,
    redirect: "error",
    signal: AbortSignal.timeout(12000),
  });
}

function resultCategory(status, body) {
  return status + "/" + (oauthErrors.find((code) => code === body.error) ?? "other");
}

function summarizeRefresh(result, previous) {
  if (result.status === 200) {
    assert(
      typeof result.body.refresh_token === "string" &&
        result.body.refresh_token.length > 0 &&
        result.body.refresh_token !== previous &&
        typeof result.body.access_token === "string",
      "Expected provider refresh rotation with new access material",
    );
    return { outcome: "rotated", tokens: result.body };
  }
  assert(
    !result.body.access_token && !result.body.refresh_token,
    "Refused refresh returned tokens",
  );
  return { outcome: resultCategory(result.status, result.body) };
}

// Forward a real refresh, hold the committed issuer reply during revocation and
// close the client connection before sending a response. Only the test observer
// gets to read the issuer's reply and check whether the successor survived.
async function loseRefreshReply(tokenEndpoint, client, predecessor, whilePending) {
  const upstream = Promise.withResolvers();
  const server = createServer(async (request, response) => {
    try {
      assert(request.method === "POST" && request.url === "/token");
      const chunks = [];
      let size = 0;
      for await (const chunk of request) {
        size += chunk.length;
        assert(size <= 16384, "Oversized token request");
        chunks.push(chunk);
      }
      const headers = { "content-type": "application/x-www-form-urlencoded" };
      if (request.headers.authorization) headers.authorization = request.headers.authorization;
      const result = await fetch(tokenEndpoint, {
        method: "POST",
        headers,
        body: Buffer.concat(chunks),
        redirect: "error",
        signal: AbortSignal.timeout(12000),
      });
      const observed = {
        status: result.status,
        body: await result.json(),
      };
      await whilePending();
      upstream.resolve(observed);
    } catch (error) {
      upstream.reject(error);
    } finally {
      response.destroy();
    }
  });

  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const endpoint = "http://127.0.0.1:" + server.address().port + "/token";
    const lost = assert.rejects(
      form(endpoint, { grant_type: "refresh_token", refresh_token: predecessor }, client),
      { name: "TypeError" },
    );
    const [observed] = await Promise.all([upstream.promise, lost]);
    return summarizeRefresh(observed, predecessor);
  } finally {
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    });
  }
}

try {
  await withIssuer(async (stack) => {
    stage = "issuer discovery";
    const fixture = await createFixture(stack, { cli: true });
    const discovery = await fixture.api("GET", "/.well-known/openid-configuration", undefined, "");
    const revocationEndpoint = new URL(discovery.revocation_endpoint);
    const tokenEndpoint = new URL(discovery.token_endpoint);
    for (const endpoint of [revocationEndpoint, tokenEndpoint]) {
      assert(endpoint.origin === stack.issuer && !endpoint.search && !endpoint.hash);
    }
    const user = await fixture.human("revocation-qualification");
    const clients = [fixture.web, fixture.native, fixture.cli];
    assert(
      fixture.web.clientSecret &&
        !fixture.native.clientSecret &&
        !fixture.cli.clientSecret &&
        new Set(clients.map(({ clientId }) => clientId)).size === clients.length,
      "Expected one confidential and two independently registered public clients",
    );

    async function revoke(token, client, type = "refresh_token") {
      const result = await form(revocationEndpoint, { token, token_type_hint: type }, client);
      if (result.ok) {
        await result.body?.cancel();
        return result.status;
      }
      return resultCategory(result.status, await result.json().catch(() => ({})));
    }

    async function active(token, client) {
      const result = await fixture.introspect(token);
      assert(typeof result.active === "boolean");
      if (result.active)
        assert(
          result.client_id === client.clientId &&
            result.sub === user.id &&
            [result.aud].flat().includes(fixture.project),
          "Active access token had incorrect identity or client",
        );
      return result.active;
    }

    async function issue(client, session) {
      const authorization = await fixture.authorize(client, session);
      const issued = await fixture.exchange(authorization, client);
      assert.equal(issued.status, 200, "Expected live authorization code exchange");
      assert(typeof issued.body.refresh_token === "string", "Expected a refresh token");
      const { payload } = fixture.verifiedJWT(issued.body.id_token, user.id, client.clientId);
      assert(payload.sid === session.sessionId, "Grant bound to an unexpected login session");
      assert(
        await active(issued.body.access_token, client),
        "New access token did not start active",
      );
      return issued.body;
    }

    const newGrant = async (client) => issue(client, await fixture.createSession(user));

    const rotate = async (tokens, client) =>
      summarizeRefresh(await fixture.refresh(tokens.refresh_token, client), tokens.refresh_token);

    async function sessionStatus(session) {
      const result = await fetch(new URL("/v2/sessions/" + session.sessionId, stack.issuer), {
        headers: { authorization: "Bearer " + stack.loginToken },
        redirect: "error",
        signal: AbortSignal.timeout(12000),
      });
      await result.body?.cancel();
      return result.status;
    }

    for (const [index, client] of clients.entries()) {
      const other = clients[(index + 1) % clients.length];
      const session = await fixture.createSession(user);

      stage = client.name + " rotated predecessor";
      const predecessor = await issue(client, session);
      const first = await rotate(predecessor, client);
      assert.equal(first.outcome, "rotated");
      const stale = {
        revocation: await revoke(predecessor.refresh_token, client),
        originalAccess: await active(predecessor.access_token, client),
        successorAccess: await active(first.tokens.access_token, client),
        successorRefresh: (await rotate(first.tokens, client)).outcome,
        predecessorReplay: (await rotate(predecessor, client)).outcome,
      };
      observe(stale, {
        revocation: 200,
        originalAccess: false,
        successorAccess: true,
        successorRefresh: "rotated",
        predecessorReplay: refusedRefresh,
      });

      stage = client.name + " lost refresh response";
      const lost = await issue(client, session);
      let earlyRevocation;
      const unseen = await loseRefreshReply(tokenEndpoint, client, lost.refresh_token, async () => {
        earlyRevocation = await revoke(lost.refresh_token, client);
      });
      assert.equal(unseen.outcome, "rotated");
      const afterLoss = {
        concurrentRevocation: earlyRevocation,
        repeatedRevocationAfterDrop: await revoke(lost.refresh_token, client),
        successorAccess: await active(unseen.tokens.access_token, client),
        successorRefresh: (await rotate(unseen.tokens, client)).outcome,
        predecessorReplay: (await rotate(lost, client)).outcome,
      };
      observe(afterLoss, {
        concurrentRevocation: 200,
        repeatedRevocationAfterDrop: 200,
        successorAccess: true,
        successorRefresh: "rotated",
        predecessorReplay: refusedRefresh,
      });

      stage = client.name + " simultaneous revoke and refresh";
      const racing = await issue(client, session);
      const [raced, revoked] = await Promise.all([
        rotate(racing, client),
        revoke(racing.refresh_token, client),
      ]);
      const race = {
        revoke: revoked,
        refresh: raced.outcome,
        successorAccess: raced.tokens ? await active(raced.tokens.access_token, client) : null,
        successorRefresh: raced.tokens ? (await rotate(raced.tokens, client)).outcome : null,
        predecessorReplay: (await rotate(racing, client)).outcome,
      };
      console.log(stage + " " + JSON.stringify(race));
      assert.equal(race.revoke, 200);
      assert.equal(race.predecessorReplay, refusedRefresh);
      if (race.refresh === "rotated") {
        assert(typeof race.successorAccess === "boolean");
        assert(["rotated", refusedRefresh].includes(race.successorRefresh));
      } else {
        assert.equal(race.refresh, refusedRefresh);
      }

      stage = client.name + " wrong client";
      const crossClientTarget = await newGrant(client);
      const crossClient = {
        revocation: await revoke(crossClientTarget.refresh_token, other),
        access: await active(crossClientTarget.access_token, client),
        refresh: (await rotate(crossClientTarget, client)).outcome,
      };
      const unauthenticatedTarget = await newGrant(client);
      const missingClient = {
        revocation: await revoke(unauthenticatedTarget.refresh_token, undefined),
        access: await active(unauthenticatedTarget.access_token, client),
        refresh: (await rotate(unauthenticatedTarget, client)).outcome,
      };
      // ZITADEL authenticates the caller here. The pinned token revocation
      // endpoint also accepts a different valid same-project client.
      observe(
        { crossClient, missingClient },
        {
          crossClient: { revocation: 200, access: false, refresh: refusedRefresh },
          missingClient: { revocation: "400/invalid_request", access: true, refresh: "rotated" },
        },
      );

      stage = client.name + " exact current token";
      const original = await issue(client, session);
      const current = await rotate(original, client);
      assert.equal(current.outcome, "rotated");
      const sameClientSibling = await newGrant(client);
      const otherClientSibling = await newGrant(other);
      const sameLoginSibling = await issue(client, session);
      const latest = {
        revocation: await revoke(current.tokens.refresh_token, client),
        repeatedRevocation: await revoke(current.tokens.refresh_token, client),
        originalAccess: await active(original.access_token, client),
        currentAccess: await active(current.tokens.access_token, client),
        currentReplay: (await rotate(current.tokens, client)).outcome,
        sameClientSibling: (await rotate(sameClientSibling, client)).outcome,
        otherClientSibling: (await rotate(otherClientSibling, other)).outcome,
        sameLoginSibling: (await rotate(sameLoginSibling, client)).outcome,
        originalLoginSession: await sessionStatus(session),
        freshSameLoginAccess: await active((await issue(client, session)).access_token, client),
        freshNewLoginAccess: await active((await newGrant(client)).access_token, client),
      };
      observe(latest, {
        revocation: 200,
        repeatedRevocation: 200,
        originalAccess: false,
        currentAccess: false,
        currentReplay: refusedRefresh,
        sameClientSibling: "rotated",
        otherClientSibling: "rotated",
        sameLoginSibling: "rotated",
        originalLoginSession: 200,
        freshSameLoginAccess: true,
        freshNewLoginAccess: true,
      });

      stage = client.name + " access token only";
      const access = await newGrant(client);
      const accessOnly = {
        revocation: await revoke(access.access_token, client, "access_token"),
        access: await active(access.access_token, client),
        refresh: (await rotate(access, client)).outcome,
      };
      observe(accessOnly, {
        revocation: 200,
        access: false,
        refresh: "rotated",
      });

      stage = client.name + " provider session removal";
      const retired = await fixture.createSession(user);
      const bound = await issue(client, retired);
      const priorStatus = await sessionStatus(retired);
      await fixture.deleteSession(retired);
      await assert.rejects(fixture.authorize(client, retired), (error) =>
        /^POST v2: HTTP (400|401|403|404)$/.test(error.message),
      );
      const originalAccess = await active(bound.access_token, client);
      const replacement = await rotate(bound, client);
      const removal = {
        originalLoginBefore: priorStatus,
        originalLoginAfter: await sessionStatus(retired),
        originalAccess,
        survivingRefresh: replacement.outcome,
        replacementAccess: replacement.tokens
          ? await active(replacement.tokens.access_token, client)
          : null,
      };
      observe(removal, {
        originalLoginBefore: 200,
        originalLoginAfter: 404,
        originalAccess: false,
        survivingRefresh: "rotated",
        replacementAccess: true,
      });
    }
  });
} catch (error) {
  // Never print errors that might include HTTP URLs, response bodies or token data.
  console.error("Issuer revocation probe failed during " + stage);
  const frame = (error.stack ?? "").match(/issuer-revoke\.mjs:(\d+:\d+)/)?.[1];
  if (frame) console.error("  issuer-revoke.mjs:" + frame);
  process.exitCode = 1;
}
