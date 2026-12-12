// A single pinned graph with an isolated store and a controllable network cut.
// The SDK always sees the same explicit loopback origin.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { getLoopbackPort } from "../issuer/stack.mjs";

const read = (path) => JSON.parse(readFileSync(new URL("../../" + path, import.meta.url)));
const pin = read("deploy/verification/versions.json").openfga.image;
const cli = [
  "run",
  "--datastore-engine",
  "memory",
  "--authn-method",
  "preshared",
  "--playground-enabled=false",
  "--metrics-enabled=false",
];
const docker = (args, env = {}) =>
  execFileSync("docker", args, {
    encoding: "utf8",
    timeout: 90000,
    env: { ...process.env, ...env },
  }).trim();

async function graph(processMode, key) {
  const vars = { OPENFGA_AUTHN_PRESHARED_KEYS: key };
  if (!processMode) {
    const container = docker(
      [
        "run",
        "--rm",
        "-d",
        "-p",
        "127.0.0.1::8080",
        "-e",
        "OPENFGA_AUTHN_PRESHARED_KEYS",
        pin,
        ...cli,
      ],
      vars,
    );
    try {
      const address = docker(["port", container, "8080/tcp"]);
      assert.match(address, /^127\.0\.0\.1:\d+$/);
      return { base: "http://" + address, close: () => docker(["rm", "-fv", container]) };
    } catch (error) {
      docker(["rm", "-fv", container]);
      throw error;
    }
  }
  const address = "127.0.0.1:" + (await getLoopbackPort());
  const grpc = "127.0.0.1:" + (await getLoopbackPort());
  const child = spawn(
    "/usr/local/bin/openfga",
    [...cli, "--http-addr", address, "--grpc-addr", grpc],
    { env: { ...vars, PATH: process.env.PATH }, stdio: "ignore" },
  );
  const closed = once(child, "close");
  return {
    base: "http://" + address,
    async close() {
      child.kill("SIGTERM");
      await Promise.race([closed, delay(3000, null, { ref: false })]);
      if (child.exitCode === null) child.kill("SIGKILL");
      await closed;
    },
  };
}

export async function withGraph(processMode, run, resources = false) {
  const key = randomBytes(32).toString("hex");
  const service = await graph(processMode, key);
  let available = true;
  let fault, delayed;
  const batches = [];
  const writes = [];
  const requests = [];
  const faults = [];
  const forward = (path, method, body) =>
    fetch(service.base + path, {
      method,
      ...(method === "POST" ? { body } : {}),
      headers: { authorization: "Bearer " + key, "content-type": "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
  const proxy = createServer(async (req, res) => {
    try {
      if (
        !available ||
        req.headers.authorization !== "Bearer " + key ||
        !req.url?.startsWith("/stores/")
      ) {
        res.writeHead(503).end();
        return;
      }
      const body = [];
      for await (const chunk of req) body.push(chunk);
      const payload = body.length ? Buffer.concat(body) : undefined;
      requests.push(req.url.split("?")[0]);
      const write = req.url.endsWith("/write");
      const batch = req.url.endsWith("/batch-check");
      if (batch) batches.push(JSON.parse(payload).checks.length);
      if (write) {
        writes.push(req.url);
        if (fault === "late-write") {
          delayed = [req.url, req.method, payload];
          fault = undefined;
          res.writeHead(503).end();
          return;
        }
      }
      const result = await forward(req.url, req.method, payload);
      let bytes = Buffer.from(await result.arrayBuffer());
      if (write && fault === "lost-write" && result.ok) {
        fault = undefined;
        res.writeHead(503).end();
        return;
      }
      if (batch && fault?.startsWith("batch-") && result.ok) {
        const page = JSON.parse(bytes);
        const ids = JSON.parse(payload).checks.map(({ correlation_id }) => correlation_id);
        const entries = ids.toReversed().map((id) => [id, page.result[id]]);
        assert(entries.every(([, value]) => value));
        if (fault === "batch-incomplete") entries.pop();
        if (fault === "batch-invalid") entries[0][1] = { error: { message: "synthetic" } };
        if (fault === "batch-unexpected") entries[0][0] = "unexpected";
        if (fault === "batch-duplicate") entries.push(entries[0]);
        // Serialize pairs directly so duplicate JSON keys reach the SDK decoder.
        bytes = Buffer.from(
          '{"result":{' +
            entries
              .map(([id, value]) => JSON.stringify(id) + ":" + JSON.stringify(value))
              .join(",") +
            "}}",
        );
        faults.push({ kind: fault, sent: entries.map(([id]) => id), requested: ids });
        fault = undefined;
      }
      res.writeHead(result.status, { "content-type": "application/json" }).end(bytes);
    } catch {
      res.writeHead(503).end();
    }
  });
  try {
    for (let i = 0; i < 100; i++) {
      if (
        await fetch(service.base + "/healthz", { signal: AbortSignal.timeout(500) }).then(
          (r) => r.ok,
          () => false,
        )
      )
        break;
      if (i === 99) throw new Error("OpenFGA startup timeout");
      await delay(100);
    }
    proxy.listen(0, "127.0.0.1");
    await once(proxy, "listening");
    const url = "http://127.0.0.1:" + proxy.address().port;
    async function post(path, body) {
      const response = await fetch(service.base + path, {
        method: "POST",
        headers: { authorization: "Bearer " + key, "content-type": "application/json" },
        body: JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(5000),
      });
      assert(response.ok, "Unexpected graph setup result");
      return response.json();
    }
    const { expected, manifest } =
      resources === "policy"
        ? read("contracts/fixtures/policy-stack.json")
        : resources
          ? read("contracts/fixtures/resource-model-v1.json").find(
              (x) => x.name === "ledger-authority",
            )
          : read("contracts/fixtures/tenant-model-v1.json").find((x) => x.name === "ledger");
    async function newStore(name, definition) {
      const { manifest, expected } = definition;
      const { id: storeId } = await post("/stores", { name });
      const { authorization_model_id: modelId } = await post(
        "/stores/" + storeId + "/authorization-models",
        expected.model,
      );
      return { key, openfga: { url, storeId, modelId }, manifest, expected };
    }
    const active = await newStore("Heimdall identity lab", { manifest, expected });
    const { storeId } = active.openfga;
    return await run({
      ...active,
      directUrl: service.base,
      async sibling(productId, definition) {
        const definitions = read("contracts/fixtures/tenant-model-v1.json");
        const sibling = await newStore(
          "Heimdall " + productId,
          definition ?? definitions.find((x) => x.name === productId),
        );
        return { ...sibling, requests, writes };
      },
      batches,
      writes,
      requests,
      faults,
      inject(mode) {
        assert(!fault && !delayed);
        fault = mode;
      },
      async drain() {
        assert(delayed);
        const submitted = JSON.parse(delayed[2]);
        const response = await forward(...delayed);
        await response.arrayBuffer();
        assert(response.ok, "Delayed graph commit failed");
        delayed = undefined;
        return submitted;
      },
      async readTuple(tuple) {
        const result = await post("/stores/" + storeId + "/read", {
          tuple_key: tuple,
          consistency: "HIGHER_CONSISTENCY",
          page_size: 10,
        });
        return (result.tuples ?? []).map(({ key }) => key);
      },
      online(value) {
        available = value;
      },
      read: async () =>
        (await post("/stores/" + storeId + "/read", { page_size: 100 })).tuples ?? [],
    });
  } finally {
    proxy.close();
    proxy.closeAllConnections();
    await service.close();
  }
}
