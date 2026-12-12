import assert from "node:assert/strict";
import { audit } from "./operations-lifecycle-state.mjs";

export function policyObserver(results, lab, workers, workspace, deployment, profile) {
  const lane = workers.map(({ language }) => language);
  const processes = workers.map(({ pid }) => pid);
  return (scenario, name, operationId, outcome, observations, receiptIds) =>
    results.observer(
      lab.options.config,
      scenario,
      lane,
      deployment,
      profile,
    )(name, {
      processes,
      workspace,
      operationId,
      outcome,
      observations,
      receiptIds,
    });
}

export async function operationReceipts(lab, workspace, operationId, stages) {
  const events = (await audit(lab, workspace)).filter((event) => event.operationId === operationId);
  return stages.map((action) => {
    const matches = events.filter(
      (event) =>
        event.eventType === "heimdall.policy.completed" &&
        event.action === action &&
        event.outcome === "succeeded" &&
        event.modelId === lab.graph.openfga.modelId,
    );
    assert.equal(matches.length, 1, "Missing or duplicate policy operation receipt");
    return matches[0].eventId;
  });
}

export async function captureDecision(lab, workspace, action, run) {
  const known = new Set(
    (await audit(lab, workspace))
      .filter(
        (event) =>
          event.eventType === "heimdall.authorization.completed" && event.action === action,
      )
      .map((event) => event.eventId),
  );
  const result = await run();
  const events = await audit(lab, workspace);
  const matches = events.filter(
    (event) =>
      event.eventType === "heimdall.authorization.completed" &&
      event.action === action &&
      !event.parentDecisionId &&
      !known.has(event.eventId),
  );
  assert.equal(matches.length, 1, "Missing or duplicate decision");
  const [decision] = matches;
  const requested = events.find(
    (event) =>
      event.eventType === "heimdall.authorization.requested" &&
      event.decisionId === decision.decisionId,
  );
  assert.equal(requested?.requestId, decision.requestId);
  return { result, decision, events };
}
