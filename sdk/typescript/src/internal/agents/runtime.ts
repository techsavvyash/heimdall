import { randomBytes } from "node:crypto";
import { hashSecret } from "../binding.js";
import { bounded } from "../cancellation.js";
import { validClientId } from "../endpoints.js";
import { checkCancellation, HeimdallError, redactError } from "../errors.js";
import { encodeIdentity } from "../identity-encoding.js";
import { ascii } from "../sign-in/transport.js";
import { identifier, logicalSubject, readAssertion, sha256 } from "./assertion.js";
import { confirmIssuingAgent } from "./issuing-agent.js";
import { AgentStore } from "./postgres.js";
import type {
  AgentOperation,
  AgentReceipt,
  AgentRuntimeOptions,
  AgentScope,
  AgentTarget,
  AuthorizeAgentManagement,
  CredentialRegistration,
  CredentialTarget,
  ExecutionMode,
  HostWorkloadVerifier,
  ManagementInput,
  OperationTarget,
  SpiffeBinding,
  VerifiedAgent,
  WorkloadInvocation,
  WorkloadRegistration,
} from "./types.js";
import { ZitadelAgentProvider } from "./zitadel.js";

type Assignment = Omit<WorkloadInvocation, "senderBinding"> & {
  senderDigest: string;
  executionDigest: string;
};
type Fields = Record<string, unknown>;
const operations: readonly AgentOperation[] = [
  "register",
  "addCredential",
  "rotateCredential",
  "revokeCredential",
  "disable",
];
const modes: readonly ExecutionMode[] = ["independent", "delegated", "instructed"];
const invalid = () => new HeimdallError("invalid_argument");
const refused = () => new HeimdallError("unauthenticated");
const unavailable = () => new HeimdallError("unavailable");
const freshId = () => randomBytes(16).toString("hex");
const providerSubject = (value: unknown): value is string =>
  identifier(value) && !value.startsWith("heimdall_agent_");

function receipt(row: Fields): AgentReceipt {
  if (
    !identifier(row.operationId) ||
    !logicalSubject(row.agentSubject) ||
    !operations.includes(row.action as AgentOperation) ||
    typeof row.revision !== "number" ||
    !Number.isSafeInteger(row.revision) ||
    row.revision <= 0 ||
    (row.credentialId !== undefined && !identifier(row.credentialId)) ||
    (row.providerCleanup !== undefined &&
      row.providerCleanup !== "pending" &&
      row.providerCleanup !== "unknown" &&
      row.providerCleanup !== "confirmed")
  )
    throw unavailable();
  return Object.freeze({
    operationId: row.operationId,
    agentSubject: row.agentSubject,
    action: row.action as AgentOperation,
    revision: row.revision,
    ...(row.credentialId === undefined ? {} : { credentialId: row.credentialId }),
    ...(row.providerCleanup === undefined ? {} : { providerCleanup: row.providerCleanup }),
  });
}

function registrationFrom(row: Fields) {
  if (!providerSubject(row.providerSubject) || !identifier(row.keyId)) throw unavailable();
  return { subject: row.providerSubject, keyId: row.keyId };
}

function cleanupTargets(row: Fields) {
  if (!Array.isArray(row.targets) || row.targets.length > 16) throw unavailable();
  return row.targets.map((target: Fields) => {
    if (
      !target ||
      !identifier(target.credentialId) ||
      !providerSubject(target.providerSubject) ||
      (target.outcome !== "pending" && target.outcome !== "unknown")
    )
      throw unavailable();
    return {
      credentialId: target.credentialId,
      providerSubject: target.providerSubject,
      outcome: target.outcome,
    };
  });
}

const validTrustDomain = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length <= 255 &&
  /^[a-z0-9_-]+(?:\.[a-z0-9_-]+)*(?![\s\S])/.test(value);

function inTrustDomain(value: unknown, domain: string): value is string {
  const prefix = "spiffe://" + domain + "/";
  if (typeof value !== "string" || value.length > 2048 || !value.startsWith(prefix)) return false;
  return value
    .slice(prefix.length)
    .split("/")
    .every((part) => /^[A-Za-z0-9._-]+(?![\s\S])/.test(part) && part !== "." && part !== "..");
}

async function trusted<T>(
  call: (signal: AbortSignal) => Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  try {
    return await bounded(call, AbortSignal.any([signal, AbortSignal.timeout(5000)]));
  } catch (error) {
    if (error instanceof HeimdallError) throw redactError(error);
    checkCancellation(signal);
    throw unavailable();
  }
}

export class AgentRuntime {
  readonly #scope: AgentScope;
  readonly #clients: readonly string[];
  readonly #workload: HostWorkloadVerifier;
  readonly #spiffe?: SpiffeBinding;
  readonly #audience: string;
  readonly #organizationId: string;
  readonly #authorizeManagement: AuthorizeAgentManagement;
  readonly #issued = new WeakMap<VerifiedAgent, { handle: string; executionDigest: string }>();

  private constructor(
    options: AgentRuntimeOptions,
    private readonly store: AgentStore,
    private readonly provider: ZitadelAgentProvider,
  ) {
    this.#scope = Object.freeze({ ...options.scope });
    this.#clients = Object.freeze([...options.clients]);
    this.#workload = Object.freeze({
      verifyRegistration: options.workload.verifyRegistration.bind(options.workload),
      verify: options.workload.verify.bind(options.workload),
    });
    if (options.spiffe !== undefined) {
      this.#spiffe = Object.freeze({
        trustDomain: options.spiffe.trustDomain,
        verify: options.spiffe.verify.bind(options.spiffe),
      });
    }
    this.#audience = options.zitadel.audience;
    this.#organizationId = options.zitadel.organizationId;
    this.#authorizeManagement = options.authorize;
  }

  static async create(options: AgentRuntimeOptions, signal: AbortSignal) {
    if (
      !options?.pool ||
      !identifier(options.scope?.productId) ||
      options.scope.productId.length > 64 ||
      !identifier(options.scope.environment) ||
      options.scope.environment.length > 64 ||
      !Array.isArray(options.clients) ||
      !options.clients.length ||
      !options.clients.every(validClientId) ||
      new Set(options.clients).size !== options.clients.length ||
      typeof options.workload?.verifyRegistration !== "function" ||
      typeof options.workload?.verify !== "function" ||
      typeof options.authorize !== "function" ||
      (options.spiffe !== undefined &&
        (!validTrustDomain(options.spiffe?.trustDomain) ||
          typeof options.spiffe.verify !== "function"))
    )
      throw invalid();
    const provider = await ZitadelAgentProvider.create(
      options.scope.issuer,
      options.zitadel,
      signal,
    );
    const store = new AgentStore(
      options.pool,
      { ...options.scope },
      options.zitadel.organizationId,
    );
    if ((await store.apply({ op: "ready" }, signal)).ready !== true) throw unavailable();
    return new AgentRuntime(options, store, provider);
  }

  #validateWorkload(value: WorkloadRegistration): WorkloadRegistration {
    if (
      !value ||
      !validClientId(value.clientId) ||
      !this.#clients.includes(value.clientId) ||
      value.audience !== this.#audience ||
      !identifier(value.workloadId)
    )
      throw refused();
    const { clientId, audience, workloadId, spiffeId } = value;
    if (
      spiffeId !== undefined &&
      (!this.#spiffe || !inTrustDomain(spiffeId, this.#spiffe.trustDomain))
    )
      throw refused();
    return { clientId, audience, workloadId, ...(spiffeId === undefined ? {} : { spiffeId }) };
  }

  async #checkSpiffe(
    spiffeId: string | undefined,
    evidence: unknown,
    signal: AbortSignal,
    senderDigest?: string,
  ) {
    if (!spiffeId) return;
    const verifier = this.#spiffe!;
    const proof = await trusted((bounded) => verifier.verify(evidence, bounded), signal);
    if (
      proof?.spiffeId !== spiffeId ||
      (senderDigest !== undefined && hashSecret(proof.senderBinding) !== senderDigest)
    )
      throw refused();
  }

  async #assignment(evidence: unknown, signal: AbortSignal): Promise<Assignment> {
    const result = await trusted((bounded) => this.#workload.verify(evidence, bounded), signal);
    const workload = this.#validateWorkload(result);
    const {
      workspaceId,
      executionId,
      credentialId,
      mode,
      authorityReference,
      senderBinding,
      expiresAt,
    } = result;
    if (
      !identifier(workspaceId) ||
      !identifier(executionId) ||
      !identifier(credentialId) ||
      !modes.includes(mode) ||
      (mode === "independent"
        ? authorityReference !== undefined
        : !identifier(authorityReference)) ||
      !Number.isSafeInteger(expiresAt) ||
      expiresAt <= Date.now()
    )
      throw refused();
    const senderDigest = hashSecret(senderBinding);
    await this.#checkSpiffe(workload.spiffeId, evidence, signal, senderDigest);
    const executionDigest = sha256(
      JSON.stringify([
        1,
        this.#scope.productId,
        this.#scope.environment,
        this.#scope.issuer,
        workload.clientId,
        workload.audience,
        workload.workloadId,
        workload.spiffeId ?? "",
        workspaceId,
        executionId,
        credentialId,
        mode,
        authorityReference ?? "",
        senderDigest,
        expiresAt,
      ]),
    );
    return {
      ...workload,
      workspaceId,
      executionId,
      credentialId,
      mode,
      senderDigest,
      executionDigest,
      expiresAt,
      ...(authorityReference === undefined ? {} : { authorityReference }),
    };
  }

  async begin(workloadEvidence: unknown, signal: AbortSignal) {
    const assignment = await this.#assignment(workloadEvidence, signal);
    const { flow } = await this.store.bindings(assignment).begin(signal, assignment);
    return Object.freeze({ flow, assertionId: hashSecret(flow), issuer: this.#scope.issuer });
  }

  async issue(
    input: { flow: string; assertion: string; workloadEvidence: unknown },
    signal: AbortSignal,
  ) {
    const assignment = await this.#assignment(input.workloadEvidence, signal);
    const flowDigest = hashSecret(input.flow);
    const proof = readAssertion(input.assertion, this.#scope.issuer, flowDigest, Date.now());
    const registration = registrationFrom(
      await this.store.apply(
        {
          ...this.store.execution(assignment),
          op: "claim",
          flowDigest,
          assertionDigest: proof.proofId,
          assertionSubject: proof.subject,
          assertionKey: proof.keyId,
        },
        signal,
      ),
    );
    const keyExpiry = await this.provider.checkRegistration(
      registration.subject,
      registration.keyId,
      signal,
    );
    const evidence = await this.provider.exchange(
      input.assertion,
      { ...proof, flowDigest },
      signal,
    );
    const expiresAt = Math.min(assignment.expiresAt, evidence.expiresAt, keyExpiry ?? Infinity);
    const issued = await this.store.bindings(assignment).issue(
      {
        credentialId: assignment.credentialId,
        executionId: assignment.executionId,
        flow: input.flow,
        evidence,
        expiresAt,
      },
      signal,
    );
    return Object.freeze({ handle: issued.handle, expiresAt: issued.expiresAt });
  }

  async #verified(handle: string, assignment: Assignment, signal: AbortSignal) {
    let registration: ReturnType<typeof registrationFrom> | undefined;
    const { executionDigest, ...bound } = assignment;
    const input = { handle, ...bound };
    const family = await this.store
      .bindings(assignment, (row) => {
        if (row.kind === "agent") registration = registrationFrom(row);
      })
      .verify(input, signal);
    if (!registration || !logicalSubject(family.principal) || family.kind !== "agent")
      throw refused();
    await this.provider.checkRegistration(registration.subject, registration.keyId, signal);
    const fresh = await this.store.bindings(assignment).verify(input, signal);
    if (fresh.familyId !== family.familyId || fresh.principal !== family.principal) throw refused();
    const verified: VerifiedAgent = Object.freeze({
      ...bound,
      actor: Object.freeze({ kind: "agent", issuer: this.#scope.issuer, subject: fresh.principal }),
      expiresAt: fresh.expiresAt,
    });
    this.#issued.set(verified, { handle, executionDigest });
    return verified;
  }

  async verify(
    input: { handle: string; workloadEvidence: unknown },
    signal: AbortSignal,
  ): Promise<VerifiedAgent> {
    return this.#verified(
      input.handle,
      await this.#assignment(input.workloadEvidence, signal),
      signal,
    );
  }

  async recheck(
    verified: VerifiedAgent,
    workloadEvidence: unknown,
    signal: AbortSignal,
  ): Promise<VerifiedAgent> {
    const previous = this.#issued.get(verified);
    if (!previous) throw refused();
    const assignment = await this.#assignment(workloadEvidence, signal);
    if (previous.executionDigest !== assignment.executionDigest) throw refused();
    return this.#verified(previous.handle, assignment, signal);
  }

  async issuingAgent(
    subject: string,
    clientId: string,
    executionId: string,
    signal: AbortSignal,
  ): Promise<boolean> {
    if (!logicalSubject(subject) || !validClientId(clientId) || !identifier(executionId))
      throw invalid();
    if (!this.#clients.includes(clientId)) return false;
    return confirmIssuingAgent(
      this.store,
      this.provider,
      { agentSubject: subject, clientId, executionId, audience: this.#audience },
      signal,
    );
  }

  async isActive(subject: string, signal: AbortSignal): Promise<boolean> {
    if (!logicalSubject(subject)) throw invalid();
    const { active } = await this.store.apply({ op: "isActive", agentSubject: subject }, signal);
    if (typeof active !== "boolean") throw unavailable();
    return active;
  }

  async #authorize(
    action: Parameters<AuthorizeAgentManagement>[1],
    input: ManagementInput & Omit<OperationTarget, "operationId">,
    signal: AbortSignal,
  ) {
    const {
      actor,
      actorEvidence,
      operationId,
      agentSubject,
      credentialId,
      providerSubject: subject,
      keyId,
    } = input;
    if (
      !ascii(actor, 4096) ||
      !identifier(operationId) ||
      (agentSubject !== undefined && !logicalSubject(agentSubject)) ||
      (credentialId !== undefined && !identifier(credentialId)) ||
      (subject !== undefined && !providerSubject(subject)) ||
      (keyId !== undefined && !identifier(keyId))
    )
      throw invalid();
    const target: OperationTarget = {
      operationId,
      ...(agentSubject === undefined ? {} : { agentSubject }),
      ...(credentialId === undefined ? {} : { credentialId }),
      ...(subject === undefined ? {} : { providerSubject: subject }),
      ...(keyId === undefined ? {} : { keyId }),
    };
    await trusted(
      (bounded) => this.#authorizeManagement(actor, action, target, bounded, actorEvidence),
      signal,
    );
    return { actor, operationId };
  }

  async #manage(
    fields: ManagementInput,
    intent: Fields,
    additions: Fields,
    signal: AbortSignal,
    verifyRegistration?: () => Promise<void>,
  ) {
    const prior = await this.store.apply({ ...fields, op: "replay", intent }, signal);
    if (prior.found !== false) return receipt(prior);
    await verifyRegistration?.();
    return receipt(
      await this.store.apply(
        {
          ...fields,
          op: "manage",
          intent,
          managementClientId: this.#clients[0],
          managementAudience: this.#audience,
          ...additions,
        },
        signal,
      ),
    );
  }

  async register(input: ManagementInput, signal: AbortSignal) {
    const fields = await this.#authorize("auth.agents.register", input, signal);
    return this.#manage(
      fields,
      { action: "register" },
      { agentSubject: "heimdall_agent_" + freshId() },
      signal,
    );
  }

  async #attach(
    action: "addCredential" | "rotateCredential",
    input: CredentialRegistration,
    signal: AbortSignal,
    previousId?: string,
  ) {
    if (
      !logicalSubject(input.agentSubject) ||
      !providerSubject(input.providerSubject) ||
      !identifier(input.keyId)
    )
      throw invalid();
    const { agentSubject, providerSubject: subject, keyId, workloadEvidence } = input;
    const fields = await this.#authorize(
      `auth.agents.${action}`,
      {
        actor: input.actor,
        actorEvidence: input.actorEvidence,
        operationId: input.operationId,
        agentSubject,
        providerSubject: subject,
        keyId,
        ...(previousId === undefined ? {} : { credentialId: previousId }),
      },
      signal,
    );
    const workload = this.#validateWorkload(
      await trusted(
        (bounded) => this.#workload.verifyRegistration(workloadEvidence, bounded),
        signal,
      ),
    );
    await this.#checkSpiffe(workload.spiffeId, workloadEvidence, signal);
    return this.#manage(
      fields,
      {
        action,
        agentSubject,
        providerSubject: subject,
        providerOrganization: this.#organizationId,
        keyId,
        previousId,
        ...workload,
      },
      {
        credentialId: freshId(),
        machineDigest: sha256(encodeIdentity(this.#scope.issuer, subject)),
      },
      signal,
      async () => {
        await this.provider.checkRegistration(subject, keyId, signal);
      },
    );
  }

  async addCredential(input: CredentialRegistration, signal: AbortSignal) {
    return this.#attach("addCredential", input, signal);
  }

  async rotateCredential(
    input: CredentialRegistration & { previousId: string },
    signal: AbortSignal,
  ) {
    if (!identifier(input.previousId)) throw invalid();
    return this.#attach("rotateCredential", input, signal, input.previousId);
  }

  async revokeCredential(input: CredentialTarget, signal: AbortSignal) {
    if (!logicalSubject(input.agentSubject) || !identifier(input.credentialId)) throw invalid();
    const fields = await this.#authorize("auth.agents.revokeCredential", input, signal);
    return this.#manage(
      fields,
      {
        action: "revokeCredential",
        agentSubject: input.agentSubject,
        credentialId: input.credentialId,
      },
      {},
      signal,
    );
  }

  async disable(input: AgentTarget, signal: AbortSignal) {
    if (!logicalSubject(input.agentSubject)) throw invalid();
    const fields = await this.#authorize("auth.agents.disable", input, signal);
    return this.#manage(
      fields,
      { action: "disable", agentSubject: input.agentSubject },
      {},
      signal,
    );
  }

  async status(input: ManagementInput, signal: AbortSignal) {
    const fields = await this.#authorize("auth.agents.status", input, signal);
    return receipt(await this.store.apply({ ...fields, op: "status" }, signal));
  }

  async retryCleanup(input: ManagementInput, signal: AbortSignal) {
    const fields = await this.#authorize("auth.agents.retryCleanup", input, signal);
    const targets = cleanupTargets(
      await this.store.apply({ ...fields, op: "cleanupTargets" }, signal),
    );
    for (const target of targets) {
      const command = { ...fields, credentialId: target.credentialId };
      try {
        if (!(await this.provider.isDisabled(target.providerSubject, signal))) {
          if (target.outcome === "unknown") continue;
          const claim = await this.store.apply({ ...command, op: "claimCleanup" }, signal);
          if (claim.updated !== true) continue;
          await this.provider.deactivate(target.providerSubject, signal);
          if (!(await this.provider.isDisabled(target.providerSubject, signal))) continue;
        }
        await this.store.apply({ ...command, op: "confirmCleanup" }, signal);
      } catch (error) {
        checkCancellation(signal);
        if (!(error instanceof HeimdallError)) throw error;
      }
    }
    return receipt(await this.store.apply({ ...fields, op: "status" }, signal));
  }
}
