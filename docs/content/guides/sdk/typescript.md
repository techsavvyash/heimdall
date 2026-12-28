---
title: TypeScript
---

Use the Promise API from a Node.js 24+ backend. For Effect applications, start with the same options and [provide the Effect layer](sdk/effect).

```sh
npm install https://github.com/techsavvyash/heimdall/releases/download/sdk/go/v0.7.0/techsavvyash-heimdall-sdk-0.7.0.tgz
```

If your package manager does not install peers automatically, install [a compatible version of Effect](sdk/effect#match-the-host-runtime) as a runtime dependency. The Promise client uses it internally.

## Create the client

This example uses the [Documents manifest and web configuration](sdk/index). Pass your PostgreSQL pool, session keys, application credentials and a Login API credential supplier from your server. `clientId` is the ID in the provisioned configuration. `redirectUri` must exactly match the registered callback.

```typescript
import {
  createHeimdall, type IdentityOptions, type RuntimeOptions,
} from "@techsavvyash/heimdall-sdk";
import { createManagedPostgresStorage } from "@techsavvyash/heimdall-sdk/postgres";

export function options(
  pool: Parameters<typeof createManagedPostgresStorage>[0],
  keys: { activeKeyId: string; keys: Record<string, Uint8Array> },
  credentials: RuntimeOptions["credentials"],
  loginCredential: IdentityOptions["loginCredential"],
  browser: { clientId: string; redirectUri: string },
  zitadelAPIAudience: string,
) {
  return {
    storage: createManagedPostgresStorage(pool, {
      productId: "documents",
      environment: "production",
      auditSinks: ["siem"],
      boundSessions: keys,
    }),
    policyVersion: "documents-v1",
    credentials,
    identity: {
      clients: [{ ...browser, profile: "browser" }],
      loginCredential,
      zitadelAPIAudience,
      async policy() {
        return {
          revision: "documents-v1",
          enrollment: { kind: "public" },
          methods: ["password"],
        };
      },
    },
    clientPolicies: [{
      clientId: browser.clientId,
      principals: ["human"],
      modes: ["independent"],
      allGranted: true,
      administration: ["sessions.revoke"],
    }],
  } satisfies RuntimeOptions;
}

export function start(
  configJSON: string, manifestJSON: string,
  runtime: ReturnType<typeof options>, signal: AbortSignal,
) {
  return createHeimdall(configJSON, manifestJSON, runtime, { signal });
}
```

Provide `credentials.clientSecret` and `credentials.openfgaKey` as server-side suppliers. Configure `siem` to match your [audit destination](operations/audit). Keep the client and pool open across requests. `allGranted` lets this web client use the caller’s existing business permissions. It grants no workspace role.

## Protect a request

Use the [browser callback](identity/browser) to establish a session. Recover the opaque handle from a protected cookie or server-side session. Pair it with the registered client ID from your backend configuration.

```typescript
import { HeimdallError, type Heimdall } from "@techsavvyash/heimdall-sdk";

export async function publish(
  auth: Heimdall,
  clientId: string,
  handle: string,
  workspaceId: string,
  signal: AbortSignal,
  save: (workspace: string, signal: AbortSignal) => Promise<void>,
) {
  if (!auth.authenticate) throw new HeimdallError("unavailable");
  const actor = await auth.authenticate({ clientId, handle }, { signal, activity: true });
  await auth.tenant(workspaceId).require(actor, "document.publish", { signal });
  await save(workspaceId, signal);
}
```

A reader gets `forbidden` and `save` never runs. Use the verified workspace in the database query. Pass the request’s signal through to the SDK and your write. Handle [denials and temporary failures](access/index) separately.

[Complete TypeScript example](https://github.com/techsavvyash/heimdall/tree/sdk/go/v0.7.0/examples/ledger/documents) · [Test this service](sdk/testing)
