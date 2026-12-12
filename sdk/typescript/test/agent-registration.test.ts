import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { ZitadelAgentProvider } from "../src/internal/agents/zitadel.js";

type RegistrationCase = {
  name: string;
  outcome: "accepted" | "unauthenticated";
  requireKeyExpiry?: boolean;
  expirationDate?: string;
  hasSecret?: boolean;
  totalResult?: string;
  machineOrganization?: string;
  keyOrganization?: string;
};

const cases = JSON.parse(
  readFileSync(
    new URL("../../../contracts/fixtures/v06-agent-registration.json", import.meta.url),
    "utf8",
  ),
).cases as RegistrationCase[];
const issuer = "https://issuer.example";

it.each(cases)("$name", async (test) => {
  const expirationDate = test.expirationDate ?? new Date(Date.now() + 60_000).toISOString();
  const responses = new Map<string, unknown>([
    [
      "/.well-known/openid-configuration",
      {
        issuer,
        jwks_uri: issuer + "/keys",
        authorization_endpoint: issuer + "/authorize",
        token_endpoint: issuer + "/token",
        introspection_endpoint: issuer + "/introspect",
        revocation_endpoint: issuer + "/revoke",
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        id_token_signing_alg_values_supported: ["RS256"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["client_secret_basic"],
        introspection_endpoint_auth_methods_supported: ["client_secret_basic"],
        revocation_endpoint_auth_methods_supported: ["client_secret_basic"],
      },
    ],
    [
      "/v2/users/machine",
      {
        user: {
          userId: "machine",
          details: { resourceOwner: test.machineOrganization ?? "organization" },
          state: "USER_STATE_ACTIVE",
          machine: { accessTokenType: "ACCESS_TOKEN_TYPE_JWT", hasSecret: test.hasSecret },
        },
      },
    ],
    [
      "/v2/users/keys/search",
      {
        pagination: { totalResult: test.totalResult ?? "1" },
        result: [
          {
            id: "key",
            userId: "machine",
            organizationId: test.keyOrganization ?? "organization",
            expirationDate: expirationDate || undefined,
          },
        ],
      },
    ],
  ]);
  vi.stubGlobal("fetch", (url: string) =>
    Promise.resolve(Response.json(responses.get(new URL(url).pathname))),
  );
  const signal = new AbortController().signal;
  try {
    const provider = await ZitadelAgentProvider.create(
      issuer,
      {
        audience: "project",
        organizationId: "organization",
        ...(test.requireKeyExpiry === undefined ? {} : { requireKeyExpiry: test.requireKeyExpiry }),
        managementCredential: () => Promise.resolve("example-credential"),
        introspection: { clientId: "client", clientSecret: "example-secret" },
      },
      signal,
    );
    const result = await provider.checkRegistration("machine", "key", signal).then(
      () => "accepted",
      (error: { code: string }) => error.code,
    );
    expect(result).toEqual(test.outcome);
  } finally {
    vi.unstubAllGlobals();
  }
});
