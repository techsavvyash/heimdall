import { createPrivateKey, sign } from "node:crypto";
import { open } from "node:fs/promises";
import { createHeimdall } from "@techsavvyash/heimdall-sdk";
import { createManagedPostgresStorage } from "@techsavvyash/heimdall-sdk/postgres";

export const demoHost = "127.0.0.1:18116";
export const demoOrigin = `http://${demoHost}`;
const callbackUrl = demoOrigin + "/callback";
const loginClient = "login-client";
const policyVersion = "demo-v1";

export async function readDemoSettings(path) {
  const file = await open(path, "r");
  try {
    const info = await file.stat();
    if (!info.isFile() || (info.mode & 0o077) !== 0 || info.size > 1_048_576)
      throw new Error("Use a private Documents settings file");
    const settings = JSON.parse(await file.readFile("utf8"));
    if (
      settings?.config?.clientKey !== "web" ||
      settings.config.transportProfile !== "loopback" ||
      typeof settings.config.clientId !== "string" ||
      typeof settings.config.issuer !== "string" ||
      typeof settings.workspaceId !== "string" ||
      !/^[A-Za-z0-9_-]{1,128}(?![\s\S])/.test(settings.workspaceId) ||
      !settings.manifest?.clients?.web?.redirectUris?.includes(callbackUrl) ||
      !["key", "databaseUrl", "openfgaKey", "clientSecret", "zitadelAPIAudience", "loginKey"].every(
        (field) => typeof settings[field] === "string" && settings[field].length > 0,
      )
    )
      throw new Error("Invalid Documents settings");
    return settings;
  } finally {
    await file.close();
  }
}

function loginCredential(key, issuer) {
  const iat = Math.floor(Date.now() / 1000);
  const header = { typ: "JWT", alg: "RS256", kid: loginClient };
  const claims = { sub: loginClient, iss: loginClient, aud: issuer, iat, exp: iat + 180 };
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const data = encode(header) + "." + encode(claims);
  return data + "." + sign("RSA-SHA256", Buffer.from(data), key).toString("base64url");
}

export async function createDemoClient(
  settings,
  pool,
  { authorizeWorkspaceCreation, signal } = {},
) {
  const { config, manifest } = settings;
  const storageKey = Buffer.from(settings.key, "base64");
  if (storageKey.length !== 32 || storageKey.toString("base64") !== settings.key)
    throw new Error("Invalid Documents storage key");
  const loginKey = createPrivateKey(settings.loginKey);
  if (loginKey.asymmetricKeyType !== "rsa" || loginKey.asymmetricKeyDetails.modulusLength < 2048)
    throw new Error("Invalid Documents login key");

  const startup = AbortSignal.timeout(5000);
  return createHeimdall(
    JSON.stringify(config),
    JSON.stringify(manifest),
    {
      policyVersion,
      credentials: {
        clientSecret: async () => settings.clientSecret,
        openfgaKey: async () => settings.openfgaKey,
      },
      storage: createManagedPostgresStorage(pool, {
        productId: config.productId,
        environment: config.environment,
        auditSinks: ["siem"],
        boundSessions: { activeKeyId: "demo", keys: { demo: storageKey } },
      }),
      identity: {
        clients: [{ clientId: config.clientId, profile: "browser", redirectUri: callbackUrl }],
        loginCredential: async () => loginCredential(loginKey, config.issuer),
        zitadelAPIAudience: settings.zitadelAPIAudience,
        async policy() {
          return { revision: policyVersion, methods: ["password"], enrollment: { kind: "public" } };
        },
      },
      clientPolicies: [
        {
          clientId: config.clientId,
          principals: ["human"],
          modes: ["independent"],
          allGranted: true,
          administration: [
            "sessions.revoke",
            ...(authorizeWorkspaceCreation
              ? [
                  "workspace.create",
                  "workspace.operation.read",
                  "workspace.operation.resume",
                  "membership.add_member",
                  "membership.remove_member",
                  "roles.list",
                ]
              : []),
          ],
        },
      ],
      ...(authorizeWorkspaceCreation ? { authorizeWorkspaceCreation } : {}),
    },
    { signal: signal ? AbortSignal.any([startup, signal]) : startup },
  );
}
