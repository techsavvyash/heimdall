import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";

const read = (name) =>
  JSON.parse(readFileSync(new URL("../../contracts/fixtures/" + name + ".json", import.meta.url)));
const { manifest, expected } = read("tenant-model-v1").find(({ name }) => name === "ledger");
const fixtures = read("permission-batch-v1");
const actions = ["invoice.approve", "invoice.read"];
const workspace = "north";
const subject = "policy-reader";
const audience = "policy-api";
const modelId = "policy-model";

async function response(req, res, service, state) {
  const { issuer, introspection, raw, jwk, user } = service;
  const body = async () => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    return Buffer.concat(chunks).toString();
  };
  const emit = (value) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(value);
  };
  const json = (value) => emit(JSON.stringify(value));
  switch (req.url) {
    case "/.well-known/openid-configuration":
      return json({
        issuer,
        jwks_uri: issuer + "/oauth/v2/keys",
        authorization_endpoint: issuer + "/oauth/v2/authorize",
        token_endpoint: issuer + "/oauth/v2/token",
        introspection_endpoint: issuer + "/oauth/v2/introspect",
        revocation_endpoint: issuer + "/oauth/v2/revoke",
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        id_token_signing_alg_values_supported: ["RS256"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["client_secret_basic"],
        introspection_endpoint_auth_methods_supported: ["client_secret_basic"],
        revocation_endpoint_auth_methods_supported: ["client_secret_basic"],
      });
    case "/oauth/v2/keys":
      return json({ keys: [jwk] });
    case "/oauth/v2/introspect":
      assert.equal(new URLSearchParams(await body()).get("token"), raw);
      return json(introspection);
    case "/v2/users/" + subject:
      return json(user);
    case "/stores/policy-store/authorization-models/" + modelId:
      return json({ authorization_model: { ...expected.model, id: modelId } });
    case "/stores/policy-store/batch-check": {
      assert.equal(req.method, "POST");
      assert.equal(req.headers.authorization, "Bearer fixture");
      const { checks, authorization_model_id, consistency } = JSON.parse(await body());
      assert.equal(authorization_model_id, modelId);
      assert.equal(consistency, "HIGHER_CONSISTENCY");
      assert.equal(checks.length, actions.length);
      const ids = checks.map(({ correlation_id, tuple_key }, index) => {
        assert(correlation_id);
        assert.deepEqual(tuple_key, {
          object: "workspace:" + workspace,
          user: "user:" + Buffer.from(JSON.stringify([issuer, subject])).toString("base64url"),
          relation: expected.permissions[actions[index]],
        });
        return correlation_id;
      });
      assert.notEqual(ids[0], ids[1]);
      const escaped = "\\u" + ids[0].charCodeAt(0).toString(16).padStart(4, "0") + ids[0].slice(1);
      const wire = state.sample.raw
        .replaceAll('"one"', JSON.stringify(ids[0]))
        .replaceAll('"two"', JSON.stringify(ids[1]))
        .replaceAll('"\\u006fne"', '"' + escaped + '"');
      state.checks++;
      return emit(wire);
    }
    default:
      state.unexpected = true;
      res.writeHead(404).end();
  }
}

export async function batchContract(results, workers) {
  // Serve only public protocol fixtures on loopback. The SDK owns token
  // verification, request correlation and the permission snapshot.
  let service;
  const state = { checks: 0 };
  const server = createServer((req, res) => {
    response(req, res, service, state).catch((error) => {
      state.error = error;
      res.writeHead(500).end();
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const issuer = "http://127.0.0.1:" + server.address().port;
    const config = {
      schemaVersion: 1,
      productId: manifest.productId,
      environment: "policy-contract",
      manifestVersion: manifest.version,
      issuer,
      audience,
      clientId: "policy-client",
      clientKey: "web",
      zitadelProjectId: "policy-project",
      transportProfile: "loopback",
      openfga: { url: issuer, storeId: "policy-store", modelId },
    };
    const loopback = {
      ...manifest,
      clients: { web: { transportProfile: "loopback", redirectUris: [issuer + "/callback"] } },
    };
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const kid = "fixture";
    const jwk = { ...publicKey.export({ format: "jwk" }), alg: "RS256", kid };
    const iat = Math.floor(Date.now() / 1000);
    const claims = { iss: issuer, aud: audience, sub: subject, iat, exp: iat + 600 };
    const payload = [{ alg: "RS256", kid }, claims]
      .map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"))
      .join(".");
    const raw =
      payload + "." + sign("sha256", Buffer.from(payload), privateKey).toString("base64url");
    service = {
      issuer,
      raw,
      jwk,
      introspection: { ...claims, active: true },
      user: { user: { userId: subject, state: "USER_STATE_ACTIVE", human: {} } },
    };
    for (const p of workers) {
      const observe = results.observer(config, "P1", [p.language], "contract");
      const run = async (sample) => {
        const key = randomUUID();
        state.sample = sample;
        const before = state.checks;
        const result = await p.request(
          {},
          {
            op: "policy.batch-contract",
            input: { config, manifest: loopback, actions },
            workspace,
            key,
            raw,
          },
          sample.expected ? undefined : "unavailable",
        );
        if (state.error) throw state.error;
        assert(!state.unexpected);
        assert.equal(state.checks, before + 1);
        if (sample.expected) {
          assert.equal(result.operationId, key);
          assert.deepEqual(
            result.decisions,
            actions.map((permission, index) => ({
              permission,
              allowed: sample.expected[index],
            })),
          );
        } else assert.equal(result, undefined);
        return key;
      };
      const operation = (operationId, outcome, observations) => ({
        operationId,
        outcome,
        observations,
        workspace,
        processes: [p.pid],
      });
      observe(
        "reordered-batch-results",
        operation(await run(fixtures.find(({ name }) => name === "reordered")), "parity", [
          "items-correlated-by-id",
        ]),
      );
      observe(
        "incomplete-batch-results",
        operation(await run(fixtures.find(({ name }) => name === "missing")), "unavailable", [
          "no-partial-snapshot",
        ]),
      );
      const malformed = fixtures.filter(({ expected, name }) => !expected && name !== "missing");
      const malformedIds = [];
      for (const sample of malformed) malformedIds.push(await run(sample));
      assert(malformed.some(({ name }) => name === "duplicate"));
      assert(malformed.some(({ name }) => name === "type mismatch"));
      observe(
        "malformed-batch-results",
        operation(malformedIds.at(-1), "unavailable", ["no-partial-snapshot"]),
      );
    }
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}
