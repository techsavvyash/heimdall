// Disposable product host for the real policy stack. Only application-owned
// callbacks access the records, employee limits and maintenance receipts.
import { policyBatchContract } from "./policy-batch-contract.mjs";
import { policyContract } from "./policy-contract.mjs";
import { guard, discover } from "./policy-connectors.mjs";
import { HeimdallError, parsePolicyJSON } from "@techsavvyash/heimdall-sdk";

export function policyOptions(s, settings) {
  const operator = async (actor) => actor.subject === s.operator;
  const drained = (operationId, proof) => !!proof && settings().drained?.[operationId] === proof;
  const { document, declarations, clients, invoice } = s.policyStack;
  return {
    ...(clients ? { clientPolicies: clients } : {}),
    permissionBatchSize: 7,
    resourceAccess: undefined,
    rolePolicy: {
      authorize: operator,
      authorizeMaintenance: operator,
      authorizeGrant: operator,
      verifyQuiescence: async (actor, { operationId, proof }) =>
        (await operator(actor)) && drained(operationId, proof),
    },
    resourceManagement: {
      creatorRelations: { invoice: "author", expense: "author" },
      authorizeLifecycle: async (actor, record, action) => {
        const author = settings().authors?.[record.incarnation];
        if (action === "initialize" && author) return actor.subject === author;
        return operator(actor);
      },
      lookup: async ({ workspaceId, type, id }) =>
        settings().records?.[[workspaceId, type, id].join("/")] ?? null,
      authorizeRecovery: operator,
      verifyQuiescence: async ({ operationId }, proof) => drained(operationId, proof),
    },
    resourcePolicies: {
      ...(invoice
        ? {
            invoice: {
              policy: parsePolicyJSON(JSON.stringify(invoice.document), invoice.declarations),
              resolvers: {
                "resource.deadline": ({ scope, nowMillis }) => {
                  const offset = settings().deadlines?.[scope.resourceIncarnation];
                  if (!Number.isSafeInteger(offset)) throw new HeimdallError("unavailable");
                  return { value: new Date(nowMillis + offset).toISOString() };
                },
              },
            },
          }
        : {}),
      expense: {
        policy: parsePolicyJSON(JSON.stringify(document), declarations),
        resolvers: {
          "actor.limit": ({ actor }) => {
            const value = settings().limits?.[actor.id];
            if (value === undefined) throw new HeimdallError("unavailable");
            return { value };
          },
        },
      },
    },
  };
}
export async function policyCommand(q, app, actor, run, call, effect, settings) {
  if (q.op === "policy.contract") return policyContract(q);
  if (q.op === "policy.batch-contract") return policyBatchContract(q, call);
  const tenant = await run(app.tenant(q.workspace));
  const [, kind, action] = q.op.split(".");
  if (kind === "guard") return guard(q, tenant, actor, run, call, settings.connection);
  if (kind === "discover") return discover(q, tenant, actor, run, call);
  if (kind === "permissions") return { permissions: await run(tenant.permissions(actor, call)) };
  if (kind === "batch")
    return { decisions: await run(tenant.checkPermissions(actor, q.input, call)) };
  if (kind === "roles") {
    const roles = tenant.rolePolicy;
    if (action === "read" || action === "preview") return run(roles[action](actor, call));
    return run(roles[action](actor, q.input, call));
  }
  if (kind === "recover") return run(tenant.recoverResource(actor, q.input, call));
  if (kind === "resource") {
    const resource = tenant.resource(q.name, q.target);
    const conditions = effect ? q.input : { ...call, ...q.input };
    if (action === "can")
      return { allowed: await run(resource.can(actor, q.permission, conditions)) };
    if (action === "require") {
      await run(resource.require(actor, q.permission, conditions));
      return { allowed: true };
    }
    return run(resource[action](actor, q.input, call));
  }
  throw new Error("invalid policy lab operation");
}
