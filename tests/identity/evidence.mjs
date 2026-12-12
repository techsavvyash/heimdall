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
