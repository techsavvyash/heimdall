import { checkCancellation, HeimdallError } from "../errors.js";
import { identifier } from "./assertion.js";
import type { AgentStore } from "./postgres.js";
import type { ZitadelAgentProvider } from "./zitadel.js";

type IssuingAgentSelection = {
  agentSubject: string;
  clientId: string;
  executionId: string;
  audience: string;
};

async function lookup(
  store: Pick<AgentStore, "apply">,
  input: IssuingAgentSelection,
  signal: AbortSignal,
) {
  const row = await store
    .apply({ op: "issuingAgent", ...input }, signal)
    .catch((error: unknown) => {
      // This operation's parameters have already passed runtime validation.
      // An older storage function cannot establish current issuing authority.
      if (error instanceof HeimdallError && error.code === "invalid_argument")
        throw new HeimdallError("unavailable");
      throw error;
    });
  if (row.active === false) return undefined;
  if (
    row.active !== true ||
    !identifier(row.familyId) ||
    !identifier(row.providerSubject) ||
    row.providerSubject.startsWith("heimdall_agent_") ||
    !identifier(row.keyId) ||
    typeof row.revision !== "number" ||
    !Number.isSafeInteger(row.revision) ||
    row.revision <= 0 ||
    typeof row.executionDigest !== "string" ||
    !/^[a-f0-9]{64}(?![\s\S])/.test(row.executionDigest)
  )
    throw new HeimdallError("unavailable");
  return {
    familyId: row.familyId,
    subject: row.providerSubject,
    keyId: row.keyId,
    executionDigest: row.executionDigest,
    revision: row.revision,
  };
}

export async function confirmIssuingAgent(
  store: Pick<AgentStore, "apply">,
  provider: Pick<ZitadelAgentProvider, "checkRegistration">,
  selection: IssuingAgentSelection,
  signal: AbortSignal,
): Promise<boolean> {
  checkCancellation(signal);
  const observed = await lookup(store, selection, signal);
  if (observed === undefined) return false;
  let keyExpiry: number | undefined;
  try {
    keyExpiry = await provider.checkRegistration(observed.subject, observed.keyId, signal);
  } catch (error) {
    checkCancellation(signal);
    if (error instanceof HeimdallError && error.code === "unauthenticated") return false;
    throw error;
  }
  const fresh = await lookup(store, selection, signal);
  checkCancellation(signal);
  return (
    fresh !== undefined &&
    fresh.familyId === observed.familyId &&
    fresh.revision === observed.revision &&
    fresh.subject === observed.subject &&
    fresh.keyId === observed.keyId &&
    fresh.executionDigest === observed.executionDigest &&
    (keyExpiry === undefined || keyExpiry > Date.now())
  );
}
