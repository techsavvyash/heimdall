// Test product boundary. Credential access stays private to the connector.
import { HeimdallError } from "@techsavvyash/heimdall-sdk";
import { randomBytes } from "node:crypto";
export async function discover(q, tenant, actor, run, call) {
  const discovery = await run(
    tenant.createResourceDiscovery(q.name, q.permission, {
      source: {
        scan: async () => ({
          items: [{ resource: { id: q.target, name: "Example" }, position: "1" }],
          exhausted: true,
        }),
      },
      ...(q.input
        ? { conditions: async ({ incarnation }) => ({ incarnation, attributes: q.input }) }
        : {}),
      queryKey: "current",
      activeKeyId: "lab",
      keys: { lab: randomBytes(32) },
    }),
  );
  const page = await run(discovery.list(actor, { limit: 5, ...call }));
  return { ids: page.items.map((item) => item.id) };
}
export async function guard(q, tenant, actor, run, call, connection) {
  const { first, latest, approved, task, age } = q.input;
  let seen = false;
  const dispatch = tenant.guard({
    action: "invoice.approve",
    resolve: () => {
      const effect = seen ? latest : first;
      seen = true;
      return { effect, delivery: { revision: 1 } };
    },
    requireAll: ({ effect }) => [{ permission: "read", resource: effect.resource }],
    ...(age ? { recentAuthMaxAgeMs: age } : {}),
    approval: ({ effect }) =>
      approved && effect.connectionId === connection.id && effect.accountId === connection.account,
    ...(task ? { taskBinding: ({ identity }) => identity.executionId === task } : {}),
    execute: async ({ effect }, evidence, signal) => {
      if (
        !/^http:\/\/127\.0\.0\.1:\d+$/.test(connection.url) ||
        effect.connectionId !== connection.id ||
        effect.accountId !== connection.account
      )
        throw new HeimdallError("forbidden");
      const result = await fetch(connection.url, {
        method: "POST",
        headers: {
          authorization: "Bearer " + connection.token,
          "content-type": "application/json",
        },
        body: JSON.stringify({ effect, operation: evidence.operationId }),
        signal,
        redirect: "error",
      });
      if (result.status !== 204) throw new HeimdallError("unavailable");
      return { operationId: evidence.operationId };
    },
  });
  return run(dispatch(actor, {}, { ...call, operationKey: q.key }));
}
