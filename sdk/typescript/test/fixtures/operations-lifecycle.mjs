import {
  recoverMembership,
  recoverOwnershipTransfer,
  recoverWorkspaceRetirement,
} from "@techsavvyash/heimdall-sdk/provisioning";

const recovery = {
  add_member: recoverMembership,
  transfer_owner: recoverOwnershipTransfer,
  retire_workspace: recoverWorkspaceRetirement,
};
const operatorId = "lifecycle-maintenance";

export function lifecycleWorker(deployment, pool, settings) {
  const { config, manifest, operator, cursorKey, openfgaKey, lifecycle } = deployment;
  const isOperator = (actor) => actor?.issuer === config.issuer && actor.subject === operator;
  return {
    options: {
      authorizeMembershipImport: async (scope) =>
        scope.productId === config.productId &&
        scope.environment === config.environment &&
        scope.workspaceId === settings()?.importWorkspace &&
        scope.actor.issuer === config.issuer &&
        scope.actor.subject === lifecycle.importOperator &&
        scope.target.issuer === config.issuer &&
        scope.target.subject === lifecycle.importTarget &&
        scope.roles.length === 1 &&
        ["viewer", "approver"].includes(scope.roles[0]),
      authorizeWorkspaceRetirement: async (actor, workspace) =>
        isOperator(actor) && workspace === settings()?.retireWorkspace,
    },
    async dispatch(q, app, actor, run, call) {
      const { op, workspace, input, raw } = q;
      if (op === "lifecycle.status") return run(app.onboarding.get(actor, input.operationId, call));
      if (op === "lifecycle.discover") {
        const directory = await run(
          app.createWorkspaceDiscovery({
            activeKeyId: "workspace",
            keys: { workspace: Buffer.from(cursorKey, "base64") },
          }),
        );
        const page = await run(directory.list(actor, { ...call, ...q.page }));
        return { items: page.items.map(({ id }) => id), cursor: page.nextCursor ?? "" };
      }
      if (op === "lifecycle.recover") {
        const recover = recovery[input.kind];
        return recover(
          pool,
          JSON.stringify(config),
          JSON.stringify(manifest),
          {
            operationId: input.operationId,
            expectedGeneration: input.generation,
            initiatingActor: { issuer: config.issuer, subject: input.subject },
            policyVersion: "identity-v1",
            auditSinks: ["siem"],
            recoveryToken: openfgaKey,
            verifyQuiescence: async (scope) => {
              const proof = settings()?.recovery;
              if (
                !proof ||
                !isOperator(actor) ||
                scope.productId !== config.productId ||
                scope.environment !== config.environment ||
                scope.storeId !== config.openfga.storeId ||
                scope.modelId !== config.openfga.modelId ||
                scope.operationId !== proof.operationId ||
                scope.workspaceId !== workspace ||
                scope.workspaceId !== proof.workspaceId ||
                scope.generation !== proof.generation ||
                scope.kind !== proof.kind
              )
                return null;
              return { operatorId, evidenceId: proof.evidenceId };
            },
          },
          call.signal,
        );
      }
      const tenant = await run(app.tenant(workspace));
      const target = { issuer: config.issuer, subject: q.target };
      const membership = { target, idempotencyKey: q.key };
      switch (op) {
        case "lifecycle.import":
          return run(tenant.memberships.importMember(raw, { ...membership, roles: q.roles }, call));
        case "lifecycle.grantOwner":
          return run(tenant.memberships.grantOwner(actor, membership, call));
        case "lifecycle.revokeOwner":
          return run(tenant.memberships.revokeOwner(actor, membership, call));
        case "lifecycle.retire":
          return run(tenant.retire(actor, { idempotencyKey: q.key }, call));
        default:
          throw new Error("invalid lifecycle lab operation");
      }
    },
  };
}
