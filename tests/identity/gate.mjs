import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";

// An empty loopback notification marks the SDK or product arriving at a
// boundary. Sensitive request and response bodies stay inside the worker.
export async function withGate(run) {
  const path = "/" + randomUUID();
  const arrived = Promise.withResolvers();
  const blocked = Promise.withResolvers();
  let calls = 0;
  const server = createServer(async (request, response) => {
    if (request.method !== "POST" || request.url !== path || calls !== 0) {
      response.writeHead(400).end();
      return;
    }
    calls++;
    arrived.resolve(performance.now());
    await blocked.promise;
    response.writeHead(204).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const result = await run({
      url: "http://127.0.0.1:" + server.address().port + path,
      arrived: arrived.promise,
      release: blocked.resolve,
    });
    assert.equal(calls, 1);
    return result;
  } finally {
    blocked.resolve();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

export function arrivalBefore(gate, operation) {
  return Promise.race([
    gate.arrived,
    operation.then(() => {
      throw new Error("Operation ended before reaching its gate");
    }),
  ]);
}
