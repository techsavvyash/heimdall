import { randomUUID } from "node:crypto";
import { bounded } from "../cancellation.js";
import { encodeIdentity } from "../identity-encoding.js";
import { checkCancellation, HeimdallError } from "../errors.js";
import type { SessionRuntime } from "../sessions-v06/runtime.js";
import { checkRefreshCleanup } from "../sessions-v06/cleanup.js";
import { EnrollmentOperation } from "../managed-memberships.js";
import { digest, normalizePolicy } from "../sign-in/enrollment.js";
import { SignIn } from "../sign-in/flow.js";
import { PostgresSignInStore } from "../sign-in/postgres.js";
import type { Completion } from "../sign-in/types.js";
import { createZitadelSignInProvider } from "../sign-in/zitadel.js";
import { auditEligibility, currentPolicy, checkWorkspace } from "./policy.js";
import { configureSessions, controls, requestSignal } from "./sessions.js";
import type {
  BoundIdentity,
  IdentityOptions,
  IssuedSession,
  Ports,
  SignInClient,
} from "./types.js";

const bad = () => new HeimdallError("invalid_argument");
const refused = () => new HeimdallError("forbidden");

// Capture application ports and registration values before any asynchronous setup.
export function captureIdentity(options: IdentityOptions): IdentityOptions {
  if (
    !options ||
    !Array.isArray(options.clients) ||
    options.clients.length < 1 ||
    options.clients.length > 128 ||
    typeof options.loginCredential !== "function" ||
    typeof options.policy !== "function" ||
    [
      options.verifyInvitation,
      options.readDirectory,
      options.claimEnrollment,
      options.authorizeManagement,
    ].some((port) => port !== undefined && typeof port !== "function")
  )
    throw bad();
  const clients = options.clients.map((c: SignInClient) => {
    if (!c || (!c.limits && c.profile !== "browser")) throw bad();
    return Object.freeze({ ...c, ...(c.limits ? { limits: Object.freeze({ ...c.limits }) } : {}) });
  });
  const workspace = options.workspace;
  if (workspace !== undefined && (!workspace || typeof workspace.resolve !== "function"))
    throw bad();
  return Object.freeze({
    ...options,
    clients: Object.freeze(clients),
    ...(options.registration ? { registration: Object.freeze({ ...options.registration }) } : {}),
    ...(options.recovery ? { recovery: Object.freeze({ ...options.recovery }) } : {}),
    ...(workspace
      ? {
          workspace: Object.freeze({
            resolve: workspace.resolve.bind(workspace),
            ...(workspace.authenticationAge
              ? { authenticationAge: Object.freeze({ ...workspace.authenticationAge }) }
              : {}),
            ...(workspace.idle ? { idle: Object.freeze({ ...workspace.idle }) } : {}),
          }),
        }
      : {}),
    loginCredential: options.loginCredential.bind(options),
    policy: options.policy.bind(options),
    ...(options.authorizeManagement
      ? { authorizeManagement: options.authorizeManagement.bind(options) }
      : {}),
    ...(options.verifyInvitation
      ? { verifyInvitation: options.verifyInvitation.bind(options) }
      : {}),
    ...(options.readDirectory ? { readDirectory: options.readDirectory.bind(options) } : {}),
    ...(options.claimEnrollment ? { claimEnrollment: options.claimEnrollment.bind(options) } : {}),
  });
}

async function complete(
  ports: Ports,
  options: IdentityOptions,
  runtime: SessionRuntime,
  api: Pick<BoundIdentity, "authenticate">,
  input: Completion,
  signal: AbortSignal,
): Promise<IssuedSession> {
  const { clientId, workspaceId } = input.scope;
  const { issuer, subject } = input.evidence;
  const recipient = Object.freeze({ issuer, subject });
  const grant = input.admission?.kind === "public" ? undefined : input.admission;
  const validUntil = Math.min(
    input.flowExpiresAt,
    input.evidence.expiresAt,
    grant && "validUntil" in grant ? grant.validUntil : Number.POSITIVE_INFINITY,
  );
  const current = async (s: AbortSignal) => {
    if (grant?.kind === "scim-only") {
      if (!options.readDirectory) throw new HeimdallError("unavailable");
      const entry = await bounded(
        (operation) =>
          options.readDirectory!(
            Object.freeze({ ...input.scope }),
            grant.organizationId,
            subject,
            operation,
          ),
        s,
      );
      if (
        entry?.state !== "active" ||
        entry.organizationId !== grant.organizationId ||
        entry.issuer !== issuer ||
        entry.subject !== subject ||
        entry.activationId !== grant.activationId ||
        !entry.externalId ||
        digest(entry.externalId) !== grant.externalIdDigest
      )
        return false;
    }
    const policy = await currentPolicy(ports, options, input.scope, s);
    return (
      normalizePolicy(policy, workspaceId).stamp === input.policyStamp && Date.now() < validUntil
    );
  };
  const failedAdmission = async (error: unknown): Promise<never> => {
    if (grant) {
      const denied =
        error instanceof HeimdallError &&
        (error.code === "forbidden" || error.code === "unauthenticated");
      await auditEligibility(
        ports,
        {
          scope: input.scope,
          identity: recipient,
          policyRevision: grant.policyRevision,
          policy: grant.kind,
          outcome: denied ? "denied" : "unavailable",
        },
        AbortSignal.timeout(5000),
      );
    }
    throw error;
  };
  if (Date.now() >= validUntil) return failedAdmission(refused());
  if (
    grant &&
    (!options.claimEnrollment ||
      !workspaceId ||
      workspaceId !== grant.workspaceId ||
      !ports.tenant(workspaceId).memberships)
  )
    return failedAdmission(refused());
  // Claim an enrollment source only after the private family passes its cutoff.
  const issued = await runtime
    .issue(
      clientId,
      {
        flow: input.flow,
        providerSessionId: input.providerSession.sessionId,
        providerVerifiedAt: input.providerSession.verifiedAt,
        evidence: input.evidence,
        authenticatedAt: input.authenticatedAt,
        tokens: { accessToken: input.accessToken, refreshToken: input.refreshToken },
        enterpriseEvidence: input.enterpriseEvidence,
        ...(workspaceId ? { workspaceId } : {}),
      },
      signal,
    )
    .catch(failedAdmission);
  const session = {
    clientId,
    sessionId: issued.familyId,
    handle: issued.handle,
    expiresAt: issued.expiresAt,
  };
  let admissionAuthorized = false;
  try {
    const actor = await api.authenticate(session, { signal });
    if (grant) {
      if (!(await current(signal))) throw refused();
      const claim = Object.freeze({
        scope: Object.freeze({ ...input.scope }),
        recipient,
        admission: Object.freeze({ ...grant, roles: Object.freeze([...grant.roles]) }),
      });
      const signer = await bounded((s) => options.claimEnrollment!(claim, s), signal);
      if (!signer || signer.issuer !== issuer || signer.subject === subject) throw refused();
      const sponsor = Object.freeze({ issuer: signer.issuer, subject: signer.subject });
      encodeIdentity(sponsor.issuer, sponsor.subject);
      if (!(await current(signal))) throw refused();
      admissionAuthorized = true;
      // Managed admission checks the sponsor's current authority, the recipient's
      // workspace SSO and the journal. A retry cannot resurrect a removed grant.
      const result = await ports
        .tenant(grant.workspaceId)
        .memberships!.acceptInvitation(
          actor,
          sponsor,
          { target: recipient, roles: [...grant.roles], idempotencyKey: grant.idempotencyKey },
          new EnrollmentOperation(signal, validUntil, current),
        );
      if (result.status !== "confirmed")
        throw new HeimdallError("outcome_unknown", result.operationId);
    }
    checkCancellation(signal);
    return Object.freeze(session);
  } catch (error) {
    // No handle escapes a failed admission. Permanently invalidate its family.
    try {
      await runtime.revoke(
        { principal: issued.principal },
        issued.familyId,
        randomUUID(),
        AbortSignal.timeout(5000),
      );
    } catch (cleanupError) {
      if (!(error instanceof HeimdallError && error.code === "outcome_unknown")) throw cleanupError;
    }
    if (!admissionAuthorized) return failedAdmission(error);
    throw error;
  }
}

export async function createBoundIdentity(
  ports: Ports,
  options: IdentityOptions,
  signal: AbortSignal,
): Promise<{
  api: BoundIdentity;
  activeHuman(subject: string, workspaceId: string, signal: AbortSignal): Promise<boolean>;
}> {
  const { storage, scope } = ports;
  await checkRefreshCleanup(storage.pool, scope, signal);
  const [clientSecret, loginCredential] = await Promise.all([
    bounded(ports.clientSecret, signal),
    bounded(options.loginCredential, signal),
  ]);
  const clients = options.clients.map((c) =>
    c.profile === "browser" && c.clientId === ports.clientId && c.clientSecret === undefined
      ? { ...c, clientSecret }
      : c,
  );
  const provider = await createZitadelSignInProvider(
    {
      issuer: scope.issuer,
      audience: scope.audience,
      clients,
      loginCredential,
      transportProfile: ports.profile,
      zitadelAPIAudience: options.zitadelAPIAudience,
      introspection: { clientId: ports.clientId, clientSecret },
      ...(options.registration ? { registration: options.registration } : {}),
      ...(options.recovery ? { recovery: options.recovery } : {}),
      ...(options.federationCallbackUri
        ? { federationCallbackUri: options.federationCallbackUri }
        : {}),
    },
    signal,
  );
  const runtime = configureSessions(ports, options, clients, provider.checkSession);
  const api = controls(ports, runtime);
  const flow = new SignIn<IssuedSession>(
    {
      ...scope,
      clients,
      transportProfile: ports.profile,
      flowKey: storage.cipher.signInKey(scope.productId, scope.environment),
      ...(options.flowLifetimeMs !== undefined ? { flowLifetimeMs: options.flowLifetimeMs } : {}),
    },
    {
      store: new PostgresSignInStore(storage.pool),
      provider,
      policy: (scope, s) => currentPolicy(ports, options, scope, s),
      beginBinding: (scope, s) => runtime.begin(scope.clientId, s),
      complete: (input, s) => complete(ports, options, runtime, api, input, s),
      auditEnrollment: (event, s) => auditEligibility(ports, event, s),
      ...(options.verifyInvitation ? { verifyInvitation: options.verifyInvitation } : {}),
      ...(options.readDirectory ? { readDirectory: options.readDirectory } : {}),
    },
  );
  const signIn: BoundIdentity["signIn"] = {
    async begin(input, call) {
      const s = requestSignal(call);
      const copy = { ...input };
      await storage.ready(s);
      return flow.begin(copy, s);
    },
    async advance(input, call) {
      const s = requestSignal(call);
      const copy = { ...input };
      await storage.ready(s);
      return flow.advance(copy, s);
    },
  };
  return {
    api: Object.freeze({ ...api, signIn: Object.freeze(signIn) }),
    async activeHuman(subject, workspaceId, signal) {
      if (!(await provider.activeParticipant(subject, signal))) return false;
      // An absent human cannot satisfy an SSO challenge solely by having a live account.
      await checkWorkspace(ports, options, workspaceId, ports.clientId, subject, undefined, signal);
      return true;
    },
  };
}
