import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { Pool } from "pg";
import { expect, it } from "vitest";
import type { BindingScope } from "../src/internal/binding.js";
import { RecordCipher } from "../src/internal/envelopes.js";
import { HeimdallError } from "../src/internal/errors.js";
import { encodeIdentity } from "../src/internal/identity-encoding.js";
import { resolveWorkspace } from "../src/internal/sessions-v06/policy.js";
import { SessionRuntime } from "../src/internal/sessions-v06/runtime.js";
import { ReauthenticationRequired } from "../src/internal/sessions-v06/types.js";
import type {
  Deployment,
  ClientLimits,
  LiveAccess,
  Options,
  WorkspacePolicy,
  WorkspaceRule,
} from "../src/internal/sessions-v06/types.js";

const fixture = JSON.parse(
  readFileSync(
    new URL("../../../contracts/fixtures/sessions/runtime-v1.json", import.meta.url),
    "utf8",
  ),
) as {
  deployment: Deployment;
  clients: Record<string, ClientLimits>;
  workspace: Omit<WorkspacePolicy, "resolve">;
  policyCases: { name: string; rule?: WorkspaceRule; expectedRevision?: number; error?: string }[];
};
const signal = new AbortController().signal;
const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

it.each(fixture.policyCases)("$name", async (item) => {
  const resolution = resolveWorkspace(
    {
      ...fixture.workspace,
      resolve: async () => item.rule ?? null,
    },
    { ...fixture.deployment, clientId: "mobile" },
    "north",
    signal,
  );
  const outcome = await resolution.then(
    (rule) => ({ revision: rule?.revision }),
    (error: HeimdallError) => ({ error: error.code }),
  );
  expect(outcome).toEqual(item.error ? { error: item.error } : { revision: item.expectedRevision });
});

it.skipIf(!process.env.HEIMDALL_SESSION_TEST_DB)(
  "commits current scoped policy and cutoffs with encrypted provider rotation on PostgreSQL",
  async () => {
    const pool = new Pool({ connectionString: process.env.HEIMDALL_SESSION_TEST_DB! });
    const deployment = {
      ...fixture.deployment,
      environment: `test-${randomBytes(5).toString("hex")}`,
    };
    const actor = { principal: encodeIdentity(deployment.issuer, "mira") };
    const key = Buffer.alloc(32, 23);
    const successor = Buffer.alloc(32, 77);
    const issuedTokens = new Map<string, LiveAccess>();
    let north: WorkspaceRule | null = { revision: 1, authenticationAgeMs: 300000 };
    const options: Options = {
      clients: fixture.clients,
      workspace: {
        ...fixture.workspace,
        resolve: async (scope) => (scope.workspaceId === "north" ? north : null),
      },
      cipher: new RecordCipher("initial", { initial: key }),
      authorizeManagement: async (_scope, who) => who.principal === "operator",
      verifyAccess: async (_scope, token) => {
        const result = issuedTokens.get(token);
        if (!result) throw new HeimdallError("unauthenticated");
        return result;
      },
      exchangeRefresh: async (scope, previous) => {
        const proof = live(scope, "mira");
        const accessToken = randomBytes(16).toString("hex");
        issuedTokens.set(accessToken, proof);
        return {
          evidence: { ...proof, kind: "human", source: "refresh", proofId: sha(previous) },
          tokens: { accessToken, refreshToken: randomBytes(16).toString("hex") },
        };
      },
    };
    function live(scope: BindingScope, subject: string): LiveAccess {
      return {
        issuer: scope.issuer,
        subject,
        clientId: scope.clientId,
        audience: [scope.audience],
        active: true,
        expiresAt: Date.now() + 300000,
      };
    }
    const runtime = new SessionRuntime(pool, deployment, options);
    const rotated = new SessionRuntime(pool, deployment, {
      ...options,
      cipher: new RecordCipher("successor", { initial: key, successor }),
    });
    async function start(clientId: string, subject = "mira", flow?: string) {
      const attempt = flow ?? (await runtime.begin(clientId, signal)).flow;
      const accessToken = randomBytes(16).toString("hex");
      const refreshToken = randomBytes(16).toString("hex");
      const proof = live({ ...deployment, clientId }, subject);
      issuedTokens.set(accessToken, proof);
      const family = await runtime.issue(
        clientId,
        {
          flow: attempt,
          evidence: {
            ...proof,
            kind: "human",
            source: "authorization_code",
            proofId: sha(accessToken),
            flowDigest: sha(Buffer.from(attempt, "base64url")),
          },
          tokens: { accessToken, refreshToken },
          authenticatedAt: Date.now() - 2000,
          workspaceId: "north",
          deviceLabel: "Phone",
        },
        signal,
      );
      return { family, accessToken, refreshToken };
    }
    try {
      const mobile = await start("mobile");
      const web = await start("web");
      const prior = await pool.query(
        "SELECT * FROM heimdall_bindings.session_records WHERE family_id=$1",
        [mobile.family.familyId],
      );
      expect(JSON.stringify(prior.rows)).not.toContain(mobile.accessToken);
      expect(JSON.stringify(prior.rows)).not.toContain(mobile.refreshToken);
      expect(prior.rows[0]?.envelope).toMatch(/^hr1\.initial\./);
      await expect(rotated.use("mobile", mobile.family, signal)).resolves.toMatchObject({
        family: { revision: 1 },
      });
      await expect(
        rotated.refresh("mobile", { ...mobile.family, activity: true }, signal),
      ).resolves.toMatchObject({ revision: 2 });
      const after = await pool.query(
        "SELECT * FROM heimdall_bindings.session_records WHERE family_id=$1",
        [mobile.family.familyId],
      );
      expect(after.rows[0]).toMatchObject({
        last_activity: prior.rows[0]?.last_activity,
        authenticated_at: prior.rows[0]?.authenticated_at,
        absolute_until: prior.rows[0]?.absolute_until,
        envelope: expect.stringMatching(/^hr1\.successor\./),
      });
      const northUse = { ...mobile.family, workspaceId: "north" };
      north = { revision: 2, authenticationAgeMs: 1000 };
      await expect(rotated.check("mobile", northUse, signal)).rejects.toBeInstanceOf(
        ReauthenticationRequired,
      );
      north = { revision: 3, authenticationAgeMs: 300000 };
      await expect(rotated.check("mobile", northUse, signal)).rejects.toBeInstanceOf(
        ReauthenticationRequired,
      );
      await expect(
        rotated.check("mobile", { ...mobile.family, workspaceId: "south" }, signal),
      ).resolves.toMatchObject({ revision: 2 });

      const page = await runtime.list(actor, "mira", { limit: 1 }, signal);
      expect(page.sessions).toHaveLength(1);
      await expect(
        rotated.list(actor, "mira", { cursor: page.nextCursor! }, signal),
      ).resolves.toMatchObject({
        sessions: [{ deviceLabel: "Phone" }],
      });
      await expect(
        runtime.revokeByClient(actor, "mobile", "test-forbidden", signal),
      ).rejects.toMatchObject({ code: "forbidden" });
      const pending = await runtime.begin("mobile", signal);
      const operator = { principal: "operator" };
      const cutoff = await runtime.revokeByClient(operator, "mobile", "test-cutoff", signal);
      await expect(start("mobile", "mira", pending.flow)).rejects.toMatchObject({
        code: "unauthenticated",
      });
      await expect(rotated.use("mobile", mobile.family, signal)).rejects.toMatchObject({
        code: "unauthenticated",
      });
      await expect(rotated.refresh("mobile", mobile.family, signal)).rejects.toMatchObject({
        code: "unauthenticated",
      });
      await expect(rotated.use("web", web.family, signal)).resolves.toMatchObject({
        family: { revision: 1 },
      });
      const fresh = await start("mobile");
      await expect(
        rotated.revokeByClient(operator, "mobile", "test-cutoff", signal),
      ).resolves.toEqual({ ...cutoff, replayed: true });
      await expect(rotated.use("mobile", fresh.family, signal)).resolves.toMatchObject({
        family: { revision: 1 },
      });
    } finally {
      await pool.end();
    }
  },
);
