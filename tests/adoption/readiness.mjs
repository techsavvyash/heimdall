import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { parseEnv } from "node:util";
import { setTimeout as delay } from "node:timers/promises";

const env = parseEnv(await readFile("deploy/local/.env", "utf8"));
const issuer = "http://127.0.0.1:" + (process.env.HEIMDALL_LOCAL_ISSUER_PORT ?? "8088");
const graph = "http://127.0.0.1:" + (process.env.HEIMDALL_LOCAL_OPENFGA_PORT ?? "8089");
const request = (url, headers) =>
  fetch(url, { headers, signal: AbortSignal.timeout(5000), redirect: "manual" });
let stage;
async function ready() {
  stage = "OIDC discovery";
  const discovery = await request(issuer + "/.well-known/openid-configuration");
  assert(discovery.ok);
  assert.equal((await discovery.json()).issuer, issuer);
  stage = "Login v2";
  const login = await request(issuer + "/ui/v2/login/ready");
  await login.body?.cancel();
  assert(login.ok);
  stage = "Private readiness";
  for (const path of ["/debug/ready", "/api/debug/ready"]) {
    const response = await request(issuer + path);
    await response.body?.cancel();
    assert.equal(response.status, 404);
  }
  stage = "Graph isolation";
  const denied = await request(graph + "/stores");
  await denied.body?.cancel();
  assert([401, 403].includes(denied.status));
  const stores = await request(graph + "/stores", {
    authorization: "Bearer " + env.HEIMDALL_OPENFGA_KEY,
  });
  assert(stores.ok);
  const result = await stores.json();
  if (process.argv[2] === "clean") assert.equal(result.stores?.length ?? 0, 0);
}
for (let attempt = 0; ; attempt++) {
  try {
    await ready();
    console.log("Deployment ready", process.argv[2]);
    break;
  } catch {
    if (attempt === 14) throw new Error("Readiness failed at " + stage);
    await delay(1000);
  }
}
