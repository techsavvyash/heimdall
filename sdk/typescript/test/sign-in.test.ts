import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { createPKCE } from "../src/index.js";
import { SignIn } from "../src/internal/sign-in/flow.js";
import { PostgresSignInStore } from "../src/internal/sign-in/postgres.js";
import { createZitadelSignInProvider } from "../src/internal/sign-in/zitadel.js";
import { normalizePolicy, evaluateEnrollment } from "../src/internal/sign-in/enrollment.js";
import { freshSecret, pkce } from "../src/internal/sign-in/transport.js";
import type {
  Admission,
  AdvanceInput,
  BeginInput,
  ClientRegistration,
  Completion,
  Dependencies,
  DirectoryObservation,
  Enrollment,
  EnrollmentAudit,
  FlowKey,
  Invitation,
  ObservedAccess,
  PolicyScope,
  StoredStep,
} from "../src/internal/sign-in/types.js";
import { HeimdallError } from "../src/internal/errors.js";

const fixtures = JSON.parse(
  readFileSync(
    new URL("../../../contracts/fixtures/headless-sign-in.json", import.meta.url),
    "utf8",
  ),
) as {
  flows: { name: string; profile: ClientRegistration["profile"]; outcome: string }[];
  admissions: { name: string; mode: Enrollment["kind"]; outcome: string; roles: string[] }[];
  scimGrantKeys: {
    name: string;
    activationId: string;
    externalId: string;
    roles: string[];
    idempotencyKey: string;
  }[];
  passwordEmail: { name: string; registration: boolean; verified: boolean; outcome: string }[];
};
const issuer = "https://issuer.example";
const started = 1700000000000;
const scope = { productId: "ledger", environment: "test", issuer, audience: "ledger" };
const subject = "person-a";
const organizationId = "directory-a";
const browserBinding = freshSecret();
const verifier = freshSecret();
const signal = AbortSignal.timeout(15000);
const clients = [
  {
    profile: "browser",
    clientId: "web",
    clientSecret: "known",
    redirectUri: "https://ledger.example/callback",
  },
  { profile: "native", clientId: "mobile", redirectUri: "com.ledger.app:/callback" },
  { profile: "cli", clientId: "console", redirectUri: "http://127.0.0.1:49152/callback" },
] as const satisfies readonly ClientRegistration[];

async function observed<T>(task: Promise<T>) {
  return task.then(
    (result) => ({ result, error: undefined }),
    (error: unknown) => {
      if (!(error instanceof HeimdallError)) throw error;
      return { result: undefined, error: error.code };
    },
  );
}

async function expectReplay(task: Promise<unknown>) {
  expect((await observed(task)).error).toBe("unauthenticated");
}

async function expectCompleted(task: Promise<unknown>) {
  expect(await task).toMatchObject({ kind: "completed" });
}

function store(now: () => number): Dependencies<unknown>["store"] {
  const rows = new Map<string, { key: FlowKey; step: StoredStep; claimed: boolean }>();
  const current = (key: FlowKey) => {
    const row = rows.get(key.refDigest);
    if (
      !row ||
      row.step.expiresAt <= now() ||
      row.key.browserDigest !== key.browserDigest ||
      JSON.stringify(row.key.scope) !== JSON.stringify(key.scope)
    )
      throw new HeimdallError("unauthenticated");
    return row;
  };
  return {
    async start(key, step) {
      rows.set(key.refDigest, { key, step, claimed: false });
    },
    async claim(key, step) {
      const row = current(key);
      if (row.claimed || row.step.step !== step) throw new HeimdallError("unauthenticated");
      row.claimed = true;
      return row.step;
    },
    async settle(key, next) {
      if (!current(key).claimed) throw new HeimdallError("unauthenticated");
      rows.delete(key.refDigest);
      if (next) rows.set(next.key.refDigest, { ...next, claimed: false });
    },
    async cancel(key) {
      current(key);
      rows.delete(key.refDigest);
    },
  };
}

function verified(clientId: string): ObservedAccess {
  return {
    issuer,
    subject,
    kind: "human",
    active: true,
    clientId,
    audience: [scope.audience],
    expiresAt: started + 10000,
    organizationId,
    verifiedEmail: "user@Example.com",
  };
}

function fake(name: string) {
  let now = started;
  let revision = "current";
  const strict = name.startsWith("strict-");
  const kind =
    name === "strict-invitation-bypass"
      ? "invitation-only"
      : name === "late-scim-unmapped" || name === "directory-rejection"
        ? "scim-only"
        : "public";
  const enrollment: Enrollment =
    kind === "invitation-only"
      ? { kind, roles: ["viewer"] }
      : kind === "scim-only"
        ? { kind, organizationId, ruleId: "mapping", roles: ["viewer"] }
        : { kind };
  const sso = strict
    ? {
        organizationId,
        providerId: "configured",
        policyVersion: "published",
        protocol: name === "strict-oidc" ? ("oidc" as const) : ("saml" as const),
        maxAgeMs: 10000,
      }
    : undefined;
  let release!: () => void;
  let entered!: () => void;
  const exchanging = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  const completion = vi.fn<(input: Completion) => Promise<string>>(
    async (input) => input.evidence.subject,
  );
  const session = { subject, sessionId: "provider-session", verifiedAt: started };
  const exchange = vi.fn<Dependencies<string>["provider"]["exchange"]>(async () => {
    if (name === "cancel-in-flight") {
      entered();
      await wait;
    }
    return {
      identity: { issuer, subject },
      authenticatedAt: started,
      accessToken: "private-access",
      refreshToken: "private-refresh",
    };
  });
  const verifyInvitation = vi.fn<() => Promise<Invitation | undefined>>();
  const auditEnrollment = vi.fn<(event: EnrollmentAudit) => Promise<void>>();
  const deps: Dependencies<string> = {
    store: store(() => now),
    beginBinding: async () => ({ flow: freshSecret() }),
    complete: completion,
    auditEnrollment,
    verifyInvitation,
    readDirectory: async () => {
      if (name === "directory-rejection") return Promise.reject();
      return { issuer, organizationId, subject, state: "missing" };
    },
    policy: async () => ({
      revision,
      methods: strict ? ["password", "sso"] : ["password"],
      enrollment,
      ...(sso ? { sso } : {}),
      ...(name === "register" ? { allowRegistration: true } : {}),
      ...(name === "recover" ? { allowRecovery: true } : {}),
    }),
    provider: {
      supportsRegistration: true,
      supportsRecovery: true,
      supportsFederation: true,
      authorizationUrl: (_, input) =>
        issuer + "/authorize?" + new URLSearchParams(input as Record<string, string>),
      async password({ client, state }) {
        return { url: client.redirectUri + "?code=bound&state=" + state, session };
      },
      async startFederation({ state }) {
        return {
          authorizationUrl: "https://idp.example/signin?state=" + state,
          authRequestId: "request",
          intentId: "intent",
        };
      },
      async finishFederation({ client, state }) {
        return {
          url: client.redirectUri + "?code=bound&state=" + state,
          session,
          upstreamSubject: "external",
        };
      },
      exchange,
      async observe(_, clientId) {
        if (name === "provider-inactive") throw new HeimdallError("unauthenticated");
        return {
          ...verified(clientId),
          ...(name === "wrong-signed-client" ? { clientId: "different" } : {}),
          ...(name === "strict-other-directory" ? { organizationId: "directory-b" } : {}),
        };
      },
      async register() {
        return subject;
      },
      async verifyEmail() {},
      async startRecovery() {
        return subject;
      },
      async finishRecovery() {},
    },
  };
  const flow = new SignIn(
    { ...scope, clients, flowKey: Buffer.alloc(32, 1), flowLifetimeMs: 1000 },
    deps,
    () => now,
  );
  return {
    flow,
    completion,
    exchange,
    verifyInvitation,
    auditEnrollment,
    exchanging,
    release,
    expire: () => {
      now += 1000;
    },
    changePolicy: () => {
      revision = "updated";
    },
  };
}

describe("shared headless sign-in flows", () => {
  it.each(fixtures.flows)("$name", async ({ name, profile, outcome }) => {
    const {
      flow,
      completion,
      exchange,
      verifyInvitation,
      exchanging,
      release,
      expire,
      changePolicy,
    } = fake(name);
    const { clientId } = clients.find((client) => client.profile === profile)!;
    const pair = profile === "browser" ? undefined : createPKCE();
    const base: BeginInput = {
      clientId,
      browserBinding,
      intent: "sign-in",
      workspaceId: "target",
      ...(pair && { codeChallenge: pair.codeChallenge }),
    };
    if (name === "registration-disabled")
      Object.assign(base, { intent: "enroll", method: "register" });
    if (name === "recovery-disabled") {
      base.intent = "recover";
      delete base.codeChallenge;
    }
    if (name === "unsupported-sms") Object.assign(base, { method: "sms" });
    if (name === "strict-fallback" || name === "strict-invitation-bypass") base.method = "password";
    if (name === "strict-invitation-bypass")
      Object.assign(base, { intent: "enroll", invitationRef: "invite" });
    const run = async () => {
      const begin = await flow.begin(base, signal);
      const key = { clientId, browserBinding, ref: begin.ref };
      const challenge =
        begin.step === "federation"
          ? await flow.advance(
              { ...key, step: "federation", callbackUrl: "https://ledger.example/federation" },
              signal,
            )
          : await flow.advance(
              { ...key, step: "password", identifier: "person", password: "private-password" },
              signal,
            );
      if (challenge.kind !== "redirect") throw new Error("expected redirect");
      expect(challenge.ref).not.toBe(begin.ref);
      await expect(
        flow.advance(
          { ...key, step: "password", identifier: "person", password: "secret" },
          signal,
        ),
      ).rejects.toMatchObject({ code: "unauthenticated" });
      const advance: Extract<AdvanceInput, { step: "callback" }> = {
        ...key,
        ref: challenge.ref,
        callbackUrl: challenge.url,
        step: "callback",
        ...(pair && { verifier: pair.verifier }),
      };
      if (name === "wrong-verifier") advance.verifier = createPKCE().verifier;
      if (name === "wrong-state")
        advance.callbackUrl = advance.callbackUrl.replace(/state=.+$/, "state=mismatch");
      if (name === "wrong-redirect")
        advance.callbackUrl = advance.callbackUrl.replace(":49152/", ":49153/");
      if (name === "wrong-client") advance.clientId = "web";
      if (name === "wrong-browser") advance.browserBinding = freshSecret();
      if (name === "expired") expire();
      if (name === "policy-changed") changePolicy();
      if (name === "cancel") {
        const result = await flow.advance({ ...key, ref: challenge.ref, step: "cancel" }, signal);
        await expectReplay(flow.advance(advance, signal));
        return result;
      }
      if (name === "cancel-in-flight") {
        const first = flow.advance(advance, signal);
        await exchanging;
        await flow.advance({ ...key, ref: challenge.ref, step: "cancel" }, signal);
        release();
        return first;
      }
      if (name === "concurrent-replay") {
        const first = expectCompleted(flow.advance(advance, signal));
        const second = flow.advance(advance, signal);
        await Promise.allSettled([first, second]);
        await first;
        return second;
      }
      if (name === "replay") await expectCompleted(flow.advance(advance, signal));
      return flow.advance(advance, signal);
    };
    const report = await observed(run());
    expect(report.error ?? report.result?.kind).toBe(outcome);
    const completed = outcome === "completed" || ["replay", "concurrent-replay"].includes(name);
    expect(
      completion.mock.calls.map(([input]) => [
        input.authenticatedAt,
        input.evidence.clientId,
        input.evidence.subject,
        input.evidence.source,
      ]),
    ).toEqual(completed ? [[started, clientId, subject, "authorization_code"]] : []);
    const prechecked = [
      "wrong-verifier",
      "wrong-redirect",
      "wrong-state",
      "wrong-client",
      "wrong-browser",
      "policy-changed",
    ].includes(name);
    expect(prechecked && exchange.mock.calls.length > 0).toBe(false);
    expect(verifyInvitation).not.toHaveBeenCalled();
  });
});

describe("shared enrollment decisions", () => {
  it.each(fixtures.admissions)("$name", async ({ name, mode, outcome, roles }) => {
    const target: PolicyScope = {
      ...scope,
      clientId: "web",
      workspaceId: "target",
      intent: "enroll",
    };
    const enrollment: Enrollment =
      mode === "public"
        ? { kind: mode }
        : mode === "invitation-only"
          ? { kind: mode, roles: ["editor", "viewer"] }
          : mode === "scim-only"
            ? { kind: mode, organizationId, ruleId: "mapping", roles: ["viewer"] }
            : {
                kind: mode,
                domains: [
                  {
                    domain: "example.com",
                    role: "viewer",
                    ruleId: "mapping",
                    verifiedUntil: started + (name === "domain-expired" ? 0 : 1000),
                  },
                ],
              };
    const { policy } = normalizePolicy(
      { revision: "current", methods: ["password"], enrollment },
      "target",
    );
    const access = verified("web");
    const { verifiedEmail: _, ...withoutEmail } = access;
    const evidence =
      name === "public-unverified"
        ? withoutEmail
        : name === "domain-subdomain"
          ? { ...access, verifiedEmail: "user@sub.example.com" }
          : access;
    const deps: Pick<Dependencies<string>, "verifyInvitation" | "readDirectory"> = {
      verifyInvitation: async () => ({
        invitationId: "invitation",
        workspaceId: name === "invitation-wrong-workspace" ? "elsewhere" : "target",
        recipient: { issuer, subject: name === "invitation-wrong-recipient" ? "other" : subject },
        expiresAt: started + (name === "invitation-stale" ? 0 : 1000),
        roles: name === "invitation-role" ? ["owner"] : ["viewer"],
      }),
      readDirectory: async (): Promise<DirectoryObservation> => ({
        issuer,
        organizationId: name === "scim-other-organization" ? "other" : organizationId,
        subject,
        state: name === "scim-inactive" ? "inactive" : "active",
        ...(name === "scim-unmapped" ? {} : { externalId: "scim-user" }),
        ...(name === "scim-missing-activation" ? {} : { activationId: "approved-1" }),
      }),
    };
    const decide = () =>
      observed(
        evaluateEnrollment(deps, target, evidence, policy, "opaque-invite", () => started, signal),
      );
    const decision = await decide();
    const result: Admission | undefined = decision.result;
    expect(decision.error ?? "eligible").toBe(outcome);
    expect(result?.kind).toBe(outcome === "eligible" ? mode : undefined);
    expect(result && result.kind !== "public" ? result.roles : []).toEqual(roles);
    expect(await decide()).toEqual(decision);
    const timed = result?.kind === "invitation-only" || result?.kind === "verified-domain";
    expect(result && "validUntil" in result ? result.validUntil : undefined).toBe(
      timed ? started + 1000 : undefined,
    );
    expect(result && "activationId" in result ? result.activationId : undefined).toBe(
      result?.kind === "scim-only" ? "approved-1" : undefined,
    );
  });
});

it.each(fixtures.scimGrantKeys)(
  "$name",
  async ({ activationId, externalId, roles, idempotencyKey }) => {
    const target: PolicyScope = {
      ...scope,
      clientId: "web",
      workspaceId: "target",
      intent: "enroll",
    };
    const deps = {
      readDirectory: async (): Promise<DirectoryObservation> => ({
        issuer,
        organizationId,
        subject,
        state: "active",
        externalId,
        activationId,
      }),
    };
    const { policy } = normalizePolicy(
      {
        revision: "current",
        methods: ["password"],
        enrollment: { kind: "scim-only", organizationId, ruleId: "mapping", roles },
      },
      "target",
    );
    await expect(
      evaluateEnrollment(deps, target, verified("web"), policy, undefined, () => started, signal),
    ).resolves.toMatchObject({ idempotencyKey, roles, activationId });
  },
);

it("refuses a directory rejection without an error object and records it as unavailable", async () => {
  const { flow, completion, auditEnrollment } = fake("directory-rejection");
  const input = { clientId: "web", browserBinding };
  const begin = await flow.begin(
    { ...input, workspaceId: "target", intent: "sign-in", method: "password" },
    signal,
  );
  const next = await flow.advance(
    { ...input, ref: begin.ref, step: "password", identifier: "person", password: "private" },
    signal,
  );
  if (next.kind !== "redirect") throw new Error("expected callback");
  await expect(
    flow.advance({ ...input, ref: next.ref, step: "callback", callbackUrl: next.url }, signal),
  ).rejects.toMatchObject({ code: "unavailable" });
  expect(completion).not.toHaveBeenCalled();
  expect(auditEnrollment.mock.calls[0]?.[0]).toMatchObject({ outcome: "unavailable" });
});

it("uses the same challenge to complete public registration without an implicit grant", async () => {
  const { flow, completion } = fake("register");
  const input = { clientId: "web", browserBinding };
  const begin = await flow.begin({ ...input, intent: "enroll", method: "register" }, signal);
  const email = await flow.advance(
    {
      ...input,
      ref: begin.ref,
      step: "registration",
      email: "name@example.com",
      givenName: "Given",
      familyName: "Family",
      password: "private-password",
    },
    signal,
  );
  if (email.kind !== "challenge") throw new Error("expected verify-email challenge");
  const callback = await flow.advance(
    { ...input, ref: email.ref, step: "verify_email", code: "code", password: "private-password" },
    signal,
  );
  if (callback.kind !== "redirect") throw new Error("expected callback");
  await expect(
    flow.advance(
      { ...input, ref: callback.ref, step: "callback", callbackUrl: callback.url },
      signal,
    ),
  ).resolves.toMatchObject({ kind: "completed" });
  expect(completion.mock.calls[0]![0].admission).toEqual({ kind: "public" });
});

it("completes enabled recovery without issuing a session", async () => {
  const { flow, completion } = fake("recover");
  const input = { clientId: "web", browserBinding };
  const begin = await flow.begin({ ...input, intent: "recover" }, signal);
  const reset = await flow.advance(
    { ...input, ref: begin.ref, step: "recovery", identifier: "name@example.com" },
    signal,
  );
  if (reset.kind !== "challenge") throw new Error("expected password-reset challenge");
  await expect(
    flow.advance(
      { ...input, ref: reset.ref, step: "reset_password", code: "code", password: "new-password" },
      signal,
    ),
  ).resolves.toEqual({ kind: "recovered" });
  expect(completion).not.toHaveBeenCalled();
});

it("refuses missing SQL and unsafe provider settings", async () => {
  expect(() => new PostgresSignInStore(null!)).toThrow("invalid_argument");
  await expect(
    createZitadelSignInProvider({
      ...scope,
      clients,
      loginCredential: "",
      introspection: { clientId: "web", clientSecret: "secret" },
      zitadelAPIAudience: "zitadel",
    }),
  ).rejects.toMatchObject({ code: "invalid_argument" });
});

it.each(fixtures.passwordEmail)("$name", async ({ registration, verified, outcome }) => {
  const { issuer, metadata } = JSON.parse(
    readFileSync(
      new URL("../../../contracts/fixtures/oidc-discovery.json", import.meta.url),
      "utf8",
    ),
  ) as { issuer: string; metadata: Record<string, string> };
  const client = clients[0];
  const state = "expected";
  let attached = 0;
  vi.stubGlobal("fetch", async (target: URL | string) => {
    const path = new URL(target).pathname;
    switch (path) {
      case "/.well-known/openid-configuration":
        return Response.json(metadata);
      case new URL(metadata.authorization_endpoint!).pathname:
        return new Response(null, {
          status: 302,
          headers: { location: "/login?authRequest=V2_request" },
        });
      case "/v2/sessions":
        return Response.json({ sessionId: "session", sessionToken: "credential" });
      case "/v2/sessions/session":
        return Response.json({
          session: {
            id: "session",
            factors: {
              user: { id: subject, organizationId },
              password: { verifiedAt: new Date(started).toISOString() },
            },
          },
        });
      case "/v2/settings/login":
        return Response.json({
          settings: { allowUsernamePassword: true, allowLocalAuthentication: true },
        });
      case "/v2/users/person-a":
        return Response.json({
          user: {
            userId: subject,
            state: "USER_STATE_ACTIVE",
            details: { resourceOwner: organizationId },
            human: { email: { email: "new@example.com", isVerified: verified } },
          },
        });
      case "/v2/users/person-a/authentication_methods":
        return Response.json({ authMethodTypes: ["AUTHENTICATION_METHOD_TYPE_PASSWORD"] });
      case "/v2/oidc/auth_requests/V2_request":
        attached++;
        return Response.json({
          callbackUrl: client.redirectUri + "?state=" + state + "&code=code",
        });
      default:
        throw new Error("unexpected provider request");
    }
  });
  try {
    const provider = await createZitadelSignInProvider({
      issuer,
      audience: scope.audience,
      clients: [client],
      loginCredential: "pat",
      introspection: { clientId: client.clientId, clientSecret: client.clientSecret },
      zitadelAPIAudience: "zitadel-api",
      ...(registration
        ? { registration: { organizationId, verificationURL: "https://ledger.example/verify" } }
        : {}),
    });
    const url = provider.authorizationUrl(client, {
      state,
      nonce: "bound",
      challenge: pkce(verifier),
    });
    const report = await observed(
      provider.password(
        { authorizationUrl: url, client, state, identifier: subject, password: "secret" },
        signal,
      ),
    );
    expect(report.error ?? "redirect").toBe(outcome);
    expect(attached).toBe(Number(outcome === "redirect"));
  } finally {
    vi.unstubAllGlobals();
  }
});
