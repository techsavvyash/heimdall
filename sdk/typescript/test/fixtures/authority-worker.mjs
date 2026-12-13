// Disposable application host. The private control channel carries the preapproved
// assignments. Only an opaque selector reaches the simulated application request.
import { HeimdallError } from "@techsavvyash/heimdall-sdk";
export function authorityOptions(s, settings) {
  const proof = (ref) => {
    const registry = settings().proofs ?? {};
    if (typeof ref !== "string" || !Object.hasOwn(registry, ref))
      throw new HeimdallError("unauthenticated");
    return registry[ref];
  };
  const { clients, delegation, organizationId, trustDomain, noWorkload, noHumanWorkload } =
    s.authority;
  return {
    resourceAccess: async ({ workspaceId, type, id }) =>
      type === "invoice" && settings().resources?.[id] === workspaceId,
    authority: {
      clients,
      delegation,
      agents: {
        organizationId,
        managementCredential: async () => s.adminToken,
        authorize: async (actor) => actor.subject === s.operator,
        ...(!noWorkload
          ? {
              workload: {
                verifyRegistration: async (ref) => proof(ref),
                verify: async (ref) => proof(ref),
              },
            }
          : {}),
        ...(trustDomain !== undefined
          ? { spiffe: { trustDomain, verify: async (ref) => proof(ref).svid } }
          : {}),
      },
      ...(!noHumanWorkload ? { verifyHumanWorkload: async (ref) => proof(ref) } : {}),
      resolveTask: async ({ executionId }) => {
        const task = settings().tasks?.[executionId];
        if (!task) throw new HeimdallError("forbidden");
        return task;
      },
      constrain: async (_, check) => check.actor.subject !== settings().excluded,
    },
  };
}
function principalView(p) {
  return {
    kind: p.kind,
    clientId: p.clientId,
    issuer: p.issuer,
    subject: p.subject,
    workspace: p.execution?.workspaceId,
    mode: p.execution?.mode,
    authority: p.execution?.authority.subject,
    initiator: p.execution?.initiator?.subject,
  };
}

export async function authorityCommand(q, app, principals, run, call, effect, pool) {
  const invoke = (fn, ...args) => run(effect ? fn(...args) : fn(...args, call));
  const actor = principals.get(q.actor);
  switch (q.op) {
    case "agent.register":
    case "agent.status":
    case "agent.retryCleanup":
    case "agent.disable":
    case "agent.addCredential":
    case "agent.rotateCredential":
    case "agent.revokeCredential":
      return invoke(app.agents[q.op.slice(6)], actor, q.input);
    case "agent.begin":
      return invoke(app.agents.begin, q.input);
    case "agent.issue":
      return invoke(app.agents.issue, q.input);
    case "task.bind":
      return invoke(app.executions.bind, q.execution, q.input);
    case "task.authenticate": {
      const p = await invoke(app.executions.authenticate, q.execution);
      principals.set(q.actor, p);
      return principalView(p);
    }
    case "task.api":
    case "task.tool": {
      const ingress = q.op === "task.api" ? "api" : "tool";
      const execution = ingress === "api" ? q.execution : q.input?.execution;
      if (ingress === "tool" && !execution) throw new HeimdallError("invalid_argument");
      let principal = actor;
      if (q.raw) principal = await run(app.tokens.verify(q.raw, call));
      if (q.credential) principal = await run(app.authenticate(q.credential, call));
      if (execution) principal = await invoke(app.executions.authenticate, execution);
      const tenant = await run(app.tenant(q.workspace));
      const target = q.target ? tenant.resource("invoice", q.target) : tenant;
      await run(target.require(principal, q.permission, call));
      // Simulated product effect. The independent administrator reads these rows.
      await pool.query(
        `INSERT INTO authority_fixture.effects(operation_id, workspace_id, subject, permission, target, ingress)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [q.key, q.workspace, principal.subject, q.permission, q.target ?? "", ingress],
      );
      return principalView(principal);
    }
  }
  const tenant = await run(app.tenant(q.workspace));
  switch (q.op) {
    case "task.create":
    case "task.restrict":
    case "task.revoke":
      return invoke(tenant.delegations[q.op.slice(5)], actor, q.input);
    case "task.instruct":
      return invoke(tenant.instructions.authorize, actor, q.input);
    case "task.can": {
      const resource = tenant.resource("invoice", q.target);
      return { allowed: await run(resource.can(actor, q.permission, call)) };
    }
    default:
      throw new HeimdallError("invalid_argument");
  }
}
