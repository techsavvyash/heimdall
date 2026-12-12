import assert from "node:assert/strict";

// Deliberately restrict external checks to our two verification deployments.
// The command needs no credentials and never follows the authorization URL.
const deployments = process.argv.slice(2);
assert.equal(deployments.length, 2, "Specify the deployed Ledger and Support revision IDs");
const clients = new Set();
for (const [index, product] of ["ledger", "support"].entries()) {
  const expected = deployments[index];
  assert.match(expected, /^[a-f0-9-]{36}$/);
  const origin = "https://reference-" + product + "-verification.up.railway.app";
  const get = (path) =>
    fetch(origin + path, { redirect: "manual", signal: AbortSignal.timeout(15000) });
  const health = await get("/healthz");
  assert.equal(health.status, 200);
  const state = await health.json();
  assert.equal(state.deployment, expected, "Stale deployment");
  assert.equal(state.ready, true);
  const denied = await get("/workspaces");
  assert.equal(denied.status, 401);
  await denied.body?.cancel();
  const login = await get("/auth/start");
  assert.equal(login.status, 303);
  await login.body?.cancel();
  const url = new URL(login.headers.get("location"));
  assert.equal(url.origin, "https://capability-zitadel-verification.up.railway.app");
  assert.equal(url.pathname, "/oauth/v2/authorize");
  const params = url.searchParams;
  for (const key of ["state", "nonce", "client_id", "code_challenge", "redirect_uri"])
    assert(params.getAll(key).length === 1 && params.get(key), "Missing or duplicate " + key);
  assert.equal(params.get("response_type"), "code");
  assert.equal(params.get("code_challenge_method"), "S256");
  assert.equal(new URL(params.get("redirect_uri")).origin, origin);
  const [binding] = login.headers.getSetCookie();
  for (const attr of ["HttpOnly", "Secure", "SameSite="])
    assert(binding?.includes(attr), "Missing binding cookie attribute " + attr);
  clients.add(params.get("client_id"));
  console.log(
    JSON.stringify({
      product,
      deployment: expected,
      anonymous: denied.status,
      login: login.status,
      pkce: "S256",
    }),
  );
}
assert.equal(clients.size, 2, "Products shared the same client registration");
