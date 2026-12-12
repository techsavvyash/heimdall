import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createFixture } from "../issuer/provider.mjs";
import { getLoopbackPort } from "../issuer/stack.mjs";

export async function identityFixture(stack, graph) {
  const callbacks = {
    native: "http://127.0.0.1:" + (await getLoopbackPort()) + "/callback",
    cli: "http://127.0.0.1:" + (await getLoopbackPort()) + "/callback",
  };
  const f = await createFixture(stack, { cli: true, callbacks });
  const users = {};
  for (const name of ["operator", "reader", "visitor"]) {
    const user = await f.human(name);
    const profile = await f.api("GET", "/v2/users/" + user.id);
    users[name] = { ...user, identifier: profile.user.preferredLoginName };
    assert(users[name].identifier);
  }
  const controlSession = await f.createSession(users.operator);
  const attempt = await f.authorize(f.web, controlSession, undefined, true);
  const issued = await f.exchange(attempt, f.web);
  assert.equal(issued.status, 200, "identity control exchange");
  const { payload } = f.verifiedJWT(issued.body.id_token, users.operator.id, f.web.clientId);
  assert.equal(payload.azp, f.web.clientId);
  const known = [f.project, f.web.clientId, f.native.clientId, f.cli.clientId];
  const extra = [payload.aud].flat().filter((x) => !known.includes(x));
  assert.equal(extra.length, 1, "expected the ZITADEL API audience");
  const config = {
    schemaVersion: 1,
    productId: graph.manifest.productId,
    environment: "test",
    issuer: stack.issuer,
    audience: f.project,
    clientId: f.web.clientId,
    zitadelProjectId: f.project,
    clientKey: "web",
    manifestVersion: graph.manifest.version,
    transportProfile: "loopback",
    openfga: graph.openfga,
  };
  const clients = ["browser", "native", "cli"].map((profile) => {
    const { clientId, redirectUri } = profile === "browser" ? f.web : f[profile];
    return {
      clientId,
      redirectUri,
      profile,
      ...(profile === "browser" ? {} : { limits: { absoluteMs: 3600000, idleMs: 1800000 } }),
    };
  });
  const manifest = {
    ...graph.manifest,
    clients: Object.fromEntries(
      clients.map((c) => [
        c.profile === "browser" ? "web" : c.profile,
        { transportProfile: "loopback", redirectUris: [c.redirectUri] },
      ]),
    ),
  };
  const options = {
    config,
    manifest,
    clients,
    clientSecret: f.web.clientSecret,
    openfgaKey: graph.key,
    loginToken: stack.loginToken,
    adminToken: stack.adminToken,
    zitadelAPIAudience: extra[0],
    operator: users.operator.id,
    // This registry entry is a logical member reference. No machine sign-in
    // or grant is inferred from its presence.
    directoryAgent: "agent-" + randomUUID(),
    key: randomBytes(32).toString("base64"),
    cursorKey: randomBytes(32).toString("base64"),
  };
  return { f, users, options, raw: issued.body.access_token, controlSession };
}
