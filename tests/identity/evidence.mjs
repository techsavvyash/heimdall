export function identityObserver(records, lab, ...workers) {
  if (!records) return undefined;
  const lane = workers.map(({ language }) => language);
  const processes = workers.map(({ pid }) => pid);
  return (scenario, name, profile, outcome, observations, details) => {
    records.observer(
      lab.options.config,
      scenario,
      lane,
      undefined,
      profile,
    )(name, {
      workspace: "unscoped",
      ...details,
      outcome,
      observations,
      processes,
    });
  };
}

export async function decisionCheckpoint(lab, action, workspace, enabled) {
  if (!enabled) return undefined;
  const { productId, environment } = lab.options.config;
  const read = async () => {
    const { rows } = await lab.sql.query(
      `SELECT event.event->>'payload' AS payload
       FROM heimdall.audit_decisions AS decision
       JOIN heimdall.audit_events AS event
         ON (event.product_id,event.environment,event.event_id) =
            (decision.product_id,decision.environment,decision.terminal_event_id)
       JOIN heimdall.audit_deliveries AS delivery
         ON (delivery.product_id,delivery.environment,delivery.event_id) =
            (event.product_id,event.environment,event.event_id) AND delivery.sink_id='siem'
       WHERE decision.product_id=$1 AND decision.environment=$2 AND decision.resolution='completed'`,
      [productId, environment],
    );
    return rows
      .map(({ payload }) => JSON.parse(Buffer.from(payload, "base64url")))
      .filter((entry) => entry.action === action && entry.tenantId === workspace);
  };
  const prior = new Set((await read()).map(({ eventId }) => eventId));
  return async () => (await read()).filter(({ eventId }) => !prior.has(eventId));
}
