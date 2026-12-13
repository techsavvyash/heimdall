import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

// The profile names the directory being exercised. SCIM admission has one
// protocol-independent profile, exercised with the OIDC directory. Each SSO
// fallback is a single-process requirement, so record the same-language lanes.
export function enterpriseRecorder(results, lab, a, b, protocol, workspace) {
  return (scenario, name, outcome, observations, operationId, receiptIds = []) => {
    const scim = scenario === "I2" && name !== "invitation-sso-bypass";
    if (scim && protocol !== "oidc") return;
    if (scenario === "I7" && a.language !== b.language) return;
    const workers = scenario === "I7" ? [b] : [a, b];
    const profile = scim ? "scim-only" : protocol;
    results.observer(
      lab.options.config,
      scenario,
      workers.map((w) => w.language),
      "issuer",
      profile,
    )(name, {
      outcome,
      observations,
      operationId,
      workspace,
      processes: workers.map((w) => w.pid),
      receiptIds,
    });
  };
}

// A product route reaches the write only after both SDK checks. A separate
// SQL read verifies the effect for allowed controls as well as failed requests.
export async function guardedRequest(lab, worker, credential, settings, workspace, refusal) {
  const operation = randomUUID();
  const actor = "enterprise-request";
  const result = await worker.call(
    "authenticate",
    { credential, actor },
    refusal ? [undefined, refusal] : undefined,
    settings,
  );
  if (!result.refused) {
    const decision = await worker.call(
      "can",
      { actor, workspace, permission: "invoice.read" },
      undefined,
      settings,
    );
    if (decision.allowed) {
      await lab.sql.query(
        "INSERT INTO public.enterprise_effects (operation, workspace) VALUES ($1,$2)",
        [operation, workspace],
      );
    }
  }
  const { rows } = await lab.sql.query(
    "SELECT workspace FROM public.enterprise_effects WHERE operation=$1",
    [operation],
  );
  assert.deepEqual(rows, refusal ? [] : [{ workspace }]);
  assert.equal(result.refused, refusal);
  return operation;
}

export async function familySnapshot(lab) {
  return (
    await lab.sql.query(
      "SELECT family_id FROM heimdall_bindings.families ORDER BY scope, family_id",
    )
  ).rows;
}

export function assertSameFamilies(before, after) {
  assert(before.length > 0);
  assert.equal(before.length, after.length);
  assert(
    before.every(({ family_id }, i) => family_id === after[i].family_id),
    "Changed session families",
  );
}
