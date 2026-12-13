import { auditEventDigest, createHeimdall } from "@techsavvyash/heimdall-sdk";

export async function policyBatchContract({ input, raw, workspace, key }, call) {
  const { config, manifest, actions } = input;
  const app = await createHeimdall(
    JSON.stringify(config),
    JSON.stringify(manifest),
    {
      policyVersion: "policy-contract-v1",
      credentials: { clientSecret: async () => "fixture", openfgaKey: async () => "fixture" },
      storage: {
        productId: config.productId,
        environment: config.environment,
        ready: async () => {},
        identity: { check: async () => false, invalidate: async () => {} },
        appendAudit: async (event) => ({
          productId: event.productId,
          environment: event.environment,
          eventId: event.eventId,
          recordedAt: event.recordedAt,
          payloadDigest: auditEventDigest(event),
        }),
      },
    },
    call,
  );
  const actor = await app.tokens.verify(raw, call);
  const decisions = await app.tenant(workspace).checkPermissions(actor, actions, call);
  return { decisions, operationId: key };
}
