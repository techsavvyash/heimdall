---
title: Integrate sign-in, enrollment and sessions
---

Embed the SDK in your product backend. Your product renders the sign-in screens, chooses who can enroll and authorizes changes to workspace settings. Heimdall verifies the identity, client and session, applies the current policy and audits the result.

For an existing installation, follow the [[guides/v06-migration|upgrade guide]] before activating bound sessions.

## Prepare one product and environment

1. Use the service versions pinned in `deploy/verification/versions.json`. Configure a ZITADEL project and audience, an OpenFGA store and model, and managed PostgreSQL for this product and environment. Keep the exact deployment configuration and manifest together. The [[reference-quickstart#prepare-the-product|operator quickstart]] covers the existing setup tooling.
2. Register a confidential browser OIDC client with an exact HTTPS callback URI. Keep its client secret, the OpenFGA credential and the scoped ZITADEL Login API credential on the backend. Supply the ZITADEL API audience separately from the product project audience. Configure the instance Login API and give its credential the access needed to manage login sessions and read the required user and login settings.
3. For native and CLI clients, register separate public authorization-code clients in the same project, with S256 PKCE and refresh allowed. Register each exact callback and supply explicit absolute and idle limits. The existing product setup CLI provisions confidential web registrations. Create the public device registrations through your ZITADEL operator workflow.
4. Start with the supported managed-v5 database baseline. Inspect `contracts/persistence/v06/README.md` and the [[evidence/v06-contract-migration|staging evidence]]. The disposable identity lab installs the candidate binding and sign-in migrations, then advances the compatibility gate. A production cutover requires draining old readers and writers, retiring their database admission and reauthenticating sessions without a verified binding. Keep runtime credentials separate from migration credentials.
5. Configure backend-bound session storage. Use the same active key ID and securely provisioned 32-byte key ring across replicas of this product and environment. Use a separate key ring for each scope. Set the audit delivery sinks your product operates. Keep legacy session ingress disabled when the bound profile is active.

### TypeScript Promise API

The product supplies the connection pool, deployment configuration, manifest, key ring and secret suppliers. This example enables browser password sign-in. Add policy callbacks and client registrations for the profiles your product enables.

```typescript
import { createHeimdall, type IdentityOptions, type RuntimeOptions } from "@techsavvyash/heimdall-sdk";
import { createManagedPostgresStorage } from "@techsavvyash/heimdall-sdk/postgres";

function identityRuntime(
  pool: Parameters<typeof createManagedPostgresStorage>[0],
  keys: { activeKeyId: string; keys: Record<string, Uint8Array> },
  credentials: RuntimeOptions["credentials"],
  loginCredential: IdentityOptions["loginCredential"],
  browser: { clientId: string; redirectUri: string },
  zitadelAPIAudience: string,
) {
  return {
    storage: createManagedPostgresStorage(pool, {
      productId: "ledger",
      environment: "production",
      auditSinks: ["siem"],
      boundSessions: keys,
    }),
    policyVersion: "ledger-v1",
    credentials,
    identity: {
      clients: [{ ...browser, profile: "browser" }],
      loginCredential,
      zitadelAPIAudience,
      async policy() {
        return {
          revision: "ledger-v1",
          enrollment: { kind: "public" },
          methods: ["password"],
        };
      },
    },
  } satisfies RuntimeOptions;
}

export async function start(
  configJSON: string,
  manifestJSON: string,
  options: ReturnType<typeof identityRuntime>,
  signal: AbortSignal,
) {
  return createHeimdall(configJSON, manifestJSON, options, { signal });
}
```

Match the storage product and environment to the deployment configuration. The browser registration matching the configured deployment client uses `credentials.clientSecret` when its own secret field is omitted. Keep the runtime and pool open for the life of the backend.

### TypeScript Effect API

Use the same runtime options. Create the managed runtime during backend startup and dispose it on shutdown. Pass the request signal when running a program.

```typescript
import { Heimdall, HeimdallError, type RuntimeOptions } from "@techsavvyash/heimdall-sdk/effect";
import type { SessionCredential } from "@techsavvyash/heimdall-sdk";
import * as Effect from "effect/Effect";
import * as ManagedRuntime from "effect/ManagedRuntime";

export function startEffect(configJSON: string, manifestJSON: string, options: RuntimeOptions) {
  return ManagedRuntime.make(Heimdall.layer(configJSON, manifestJSON, options));
}

export function requireInvoice(credential: SessionCredential, workspaceId: string) {
  return Effect.gen(function* () {
    const auth = yield* Heimdall;
    if (!auth.authenticate) return yield* Effect.fail(new HeimdallError("unavailable"));
    const actor = yield* auth.authenticate(credential, { activity: true });
    const workspace = yield* auth.tenant(workspaceId);
    yield* workspace.require(actor, "invoice.read");
  });
}
```

Run `runtime.runPromise(requireInvoice(credential, workspaceId), { signal })` at the handler boundary. Call the same sign-in and session methods through the Effect service. The service supplies cancellation from the running program. Check that the optional identity surfaces are available at startup.

### Go API

Pass the same kind of deployment and manifest documents. Supply `identity` with the actual `SignInClient` registrations, a scoped `LoginCredential` supplier, the `ZitadelAPIAudience` and the product's `Policy` resolver.

```go
package ledger

import (
    "context"
    "database/sql"

    heimdall "github.com/techsavvyash/heimdall/sdk/go"
    "github.com/techsavvyash/heimdall/sdk/go/postgres"
)

func Start(ctx context.Context, db *sql.DB, config, manifest []byte,
    keys *postgres.BoundSessionKeys, credentials heimdall.Credentials,
    identity *heimdall.IdentityOptions,
) (*heimdall.Client, error) {
    storage, err := postgres.NewManagedStorage(db, postgres.StorageOptions{
        ProductID: "ledger", Environment: "production",
        AuditSinks: []string{"siem"}, BoundSessions: keys,
    })
    if err != nil {
        return nil, err
    }
    return heimdall.New(ctx, config, manifest, heimdall.Options{
        Storage: storage, Identity: identity,
        Credentials: credentials, PolicyVersion: "ledger-v1",
    })
}

func RequireInvoice(ctx context.Context, auth *heimdall.Client,
    credential heimdall.SessionCredential, workspaceID string,
) error {
    actor, err := auth.Authenticate(ctx, credential, heimdall.AuthenticateOptions{Activity: true})
    if err != nil {
        return err
    }
    return auth.Tenant(workspaceID).Require(ctx, actor, "invoice.read")
}
```

## Attach the browser to your product

Mount a public page such as `GET /sign-in`, a same-origin step endpoint and the registered callback on your product backend. Use your product's layout, account chooser and error copy. Embed the SDK only in the backend. A checkout page can redirect an unsigned browser to this sign-in and resume the checkout after a fresh workspace authorization.

1. The product resolves the client registration and optional workspace from trusted routing. Generate a fresh browser binding from 32 random bytes encoded as unpadded base64url. Tie it to this browser with server-side attempt state or a secure HttpOnly cookie. Begin with the intent `sign-in`, `enroll` or `recover`.
2. Render the SDK's returned `step` and preserve its opaque `ref`. Guard form submissions with the browser binding, a same-origin or CSRF check and rate limits. Replace the reference after each step. For a redirect, use the URL returned by the SDK.
3. At the callback, recover the latest reference and reconstruct the absolute callback URL from the trusted configured origin and the received request. Continue the same transaction. The SDK checks callback binding, issuer, state, client, proof, expiry and replay.
4. On `completed`, retain the `clientId` and opaque `handle` in a Secure, HttpOnly, SameSite=Lax cookie or product-owned server-side session state. Keep `sessionId` available for management. The browser can then continue to the authorized product route. Cancel with `step: "cancel"`, discard stale flow state and start a fresh attempt after expiry. Keep URLs containing codes, credentials and passwords out of logs and analytics.

These calls belong to the product backend. Recover `binding` and `ref` from the current attempt at each handler.

```typescript
import type { BoundIdentity } from "@techsavvyash/heimdall-sdk";

type FlowBinding = { clientId: string; browserBinding: string };

export function begin(auth: BoundIdentity, binding: FlowBinding, signal: AbortSignal) {
  return auth.signIn.begin({ ...binding, intent: "sign-in", method: "password" }, { signal });
}

export function password(
  auth: BoundIdentity, binding: FlowBinding, ref: string,
  identifier: string, password: string, signal: AbortSignal,
) {
  return auth.signIn.advance(
    { ...binding, ref, step: "password", identifier, password }, { signal },
  );
}

export function complete(
  auth: BoundIdentity, binding: FlowBinding, ref: string, callbackUrl: string, signal: AbortSignal,
) {
  return auth.signIn.advance({ ...binding, ref, step: "callback", callbackUrl }, { signal });
}
```

In Go use `auth.SignIn().Begin(ctx, heimdall.SignInBegin{…})` and `auth.SignIn().Advance(ctx, heimdall.SignInAdvance{…})`. Read the next step from the returned progress, or the issued credential from the completed result. The Effect equivalent yields the calls on `auth.signIn`.

## Sign in from native apps and CLIs

1. The device generates a fresh PKCE verifier, for example 32 cryptographically random bytes encoded as unpadded base64url. Hash the ASCII verifier with SHA-256 and encode the digest as unpadded base64url. Supply only this `codeChallenge` when beginning sign-in. Keep the verifier in the device process.
2. Open the product's sign-in page in the system browser using an opaque product attempt reference. The product backend drives the SDK flow. The SDK binds the authorization request, generates the OIDC state and nonce and sends the S256 challenge to ZITADEL.
3. Receive the issuer callback at that app's exact registered redirect. The local proof uses separate `http://127.0.0.1:<port>/callback` listeners for native and CLI. The device returns the callback URL and original verifier to the product backend through the corresponding attempt. The backend submits `step: "callback"` with the latest reference, browser binding and verifier to Heimdall.
4. Store the issued opaque handle in the device's OS-protected storage, scoped to the product and client. The SDK keeps provider access and refresh tokens in encrypted backend storage. Serialize refresh by local session. Call the product refresh endpoint and persist the returned credential atomically. Require a fresh sign-in after an ambiguous or refused refresh. For logout, request scoped backend revocation and clear the local credential.

```mermaid
sequenceDiagram
  participant Device
  participant Browser
  participant Product
  participant Issuer as ZITADEL
  Device->>Product: Begin with S256 challenge
  Device->>Browser: Open product sign-in
  Browser->>Product: Submit the current step
  Product->>Issuer: Verify login and bind authorization code
  Browser->>Device: Visit the registered callback
  Device->>Product: Return callback and verifier
  Product->>Issuer: Redeem and verify
  Product-->>Device: Opaque session credential
```

The fixture uses Chromium and private filesystem storage. Platform app links, keychain integration and app distribution remain product work.

## Choose an enrollment policy

Resolve `identity.policy` in TypeScript or `IdentityOptions.Policy` in Go for the SDK-supplied product, environment, client, intent and workspace. Read trusted product settings, maintain explicit policy revisions and grant editing authority through a product-specific permission. Set the allowed methods, enrollment type and role bounds independently for each workspace.

| Policy | Product input | SDK enforcement |
| --- | --- | --- |
| `public` | Set `allowRegistration` or `allowRecovery` in policy. Configure `registration` with the ZITADEL organization and verification URL, and `recovery` with the organization and reset URL. Enable the corresponding provider settings and configure email delivery. | Registration requires verified email before login. Public enrollment issues a product session without granting a workspace role. Recovery changes the password and requires a separate sign-in. |
| `invitation-only` | Supply an opaque `invitationRef` on `enroll`. Implement `verifyInvitation` against your invitation store. Bind the invite to the verified issuer and subject, workspace, expiry and approved roles. | Compares trusted recipient and workspace evidence and enforces current role bounds. An invitation never waives strict SSO. |
| `verified-domain` | Provide exact domain rules with proof expiry, a rule ID and a starting role. Verify the organization controls the domain and maintain that proof. | Requires a provider-verified email for a current domain rule scoped to the requested workspace. |
| `scim-only` | Map the directory organization and approved rule to a workspace. Supply `readDirectory` with authoritative state and SCIM external ID for the verified subject. Use an approved activation ID for enrollment. | Rechecks active directory state and activation evidence for admission. Protected operations recheck active directory state and current tenant policy. |

For public signup, begin with intent `enroll` and method `register`. The registration turn accepts email, given name, family name and password. The `verify_email` turn accepts the issuer's code and the password, then continues to the callback. For password recovery, begin with intent `recover` and method `password`, including for a device. Submit the identifier, then the reset code and new password. A `recovered` result completes the reset. Start sign-in separately.

For nonpublic enrollment, implement `claimEnrollment` or `ClaimEnrollment`. Atomically claim the approved source in your product journal and return the authorized sponsor's issuer and subject. Retain one stable enrollment operation key and its outcome. Heimdall checks the sponsor's current grant authority, records the durable managed operation and enforces the approved starting roles. If a write has an uncertain outcome, reconcile the existing operation before retrying. Retain enough history to prevent a replay from restoring a removed grant.

For SCIM, use organization-scoped writer and reader credentials separately. The public `createDirectoryReader` and Go `provisioning.NewDirectoryReader` help read the current provider user and directory identity. Your product supplies the approved activation ID from trusted lifecycle evidence. Schedule deactivation and reactivation workflows using the [[evidence/phase-6-scim-deactivation|directory lifecycle integration]]. A historical activation event cannot replace a current active read or a current grant decision.

## Configure strict tenant SSO

1. Authorize a product administrator to manage identity for the mapped ZITADEL organization. Use `prepareEnterpriseProvider` from `@techsavvyash/heimdall-sdk/provisioning` or Go `provisioning.PrepareEnterpriseProvider` to prepare a candidate. Supply SAML metadata XML or the upstream HTTPS OIDC issuer and client credentials. The helper returns SAML metadata or an OIDC callback for the enterprise IdP administrator. Keep a durable dispatch claim. If creation is uncertain, recover a verified provider ID before continuing.
2. Configure the product's `federationCallbackUri` or `FederationCallbackURI` for the upstream intent return. Keep this route separate from the registered application code callback. On the first return advance with `step: "federation"`. Follow the SDK's next redirect and complete the application's `callback` step.
3. Test the candidate in a scoped verification workspace. Use `verifyEnterpriseProviderTest` or `VerifyEnterpriseProviderTest` with a principal freshly authenticated there, then publish the tested configuration through your authorized settings workflow. Keep setup credentials out of login requests and clients.
4. Resolve the published workspace policy with the required method `sso`, organization ID, provider ID, protocol `saml` or `oidc`, policy version and maximum authentication age in milliseconds. If using a separate `tenantSSOPolicy` source, keep it in agreement with the identity policy. Start a new target-workspace login whenever the available evidence fails that workspace's current policy.

The product binds accounts by issuer and subject. Independent directories keep separate accounts. After a workspace switch, establish the target account's session when required and evaluate that subject's own memberships. Use the verified target issuer, subject, client and workspace evidence at every check. [[design/enterprise-contract|Enterprise contract]]

### Finish directory cleanup before reactivation

In managed mode, grant the lifecycle worker `USAGE` on `heimdall_managed` and `SELECT` on `heimdall_managed.operations`. Both SDKs check for unfinished membership changes to the same subject before acknowledging cleanup. A conflict keeps the identity denied. Reconcile the pending operation through the managed recovery path, then retry cleanup for the same revision. A confirmed pre-dispatch cancellation is safe to retry. An uncertain graph write keeps the workspace blocked until the outcome is resolved.

## Authorize every request and manage sessions

- Recover the credential for the verified client and call `authenticate` or `Authenticate` on each protected request. Pass that request's principal to the target workspace's `require` or `Require` before reading or writing business data. Use the permission declared in your manifest. Apply this backend check even when the UI displays a product role.
- Mark foreground activity only for an operation that should extend idle time after authorization. The SDK checks current identity and cutoffs, then any workspace session rule, SSO, membership and permission. Background refresh leaves the original absolute deadline and authentication age unchanged. Browser defaults are eight hours absolute and 30 minutes idle. The provider may end a session sooner.
- Configure `identity.workspace` or `IdentityOptions.Workspace` with permitted authentication-age and idle ranges and a trusted resolver. Return a monotonic revision for each workspace policy change, including an explicit revision when removing a previous override. Use `null` or `nil` for genuine absence. Treat an unavailable policy source as an error and require reauthentication at the applicable deadline.
- Use `sessions.list` to show a person's sessions. Follow the opaque cursor. Use `revoke` for one family, `revokeAll` for the subject in this product and environment, and `revokeByClient` for every existing family belonging to the verified client in that scope. Go exposes `List`, `Revoke`, `RevokeAll` and `RevokeByClient` under `Sessions()`. Use `authorizeManagement` or `AuthorizeManagement` for cross-account or client-wide authority. Heimdall checks verified ownership for self-service.
- Supply a stable idempotency key for each intended revocation. A confirmed result establishes the durable local cutoff. The next protected request or refresh in that scope fails, while authorized work from before the cutoff may finish. Separate client, product and environment scopes keep their independent sessions. Replaying the receipt preserves newer sign-ins.

The device and browser flows use backend-bound handles. Standalone bearer ingress and older readers that bypass the authoritative cutoff are incompatible with this profile. Use the member directory for separately authorized workspace-scoped membership reads. Membership removal and session revocation address different scopes. [[review/identity/sessions|Sessions and members]]

## Confirm the local cutoff and reconcile issuer cleanup

When an authorized operator revokes a session, the committed cutoff takes effect across replicas immediately. The SDK also attempts to revoke the matching refresh grant in ZITADEL. Store the operation key with the product request. If a response is lost, repeat the same command with the same key and authorized actor. A later login remains valid.

| Result | Product response |
| --- | --- |
| `status = confirmed` | Report that Heimdall has signed out the affected sessions. Read the separate cleanup field before reporting anything about the issuer. |
| `providerCleanup = confirmed` | The SDK received a successful response for each known current refresh grant in this operation, or no such grants needed cleanup. |
| `providerCleanup = pending` | A dependency failed, a rotation is still in progress or a batch has more work. Retry with backoff. |
| `providerCleanup = unknown` | The issuer may have rotated a token without returning its successor. Keep the local cutoff in force and record an unresolved issuer outcome. A late, verified successor can allow a later retry to resolve it. |

A product may run a bounded maintenance pass for one registered client. Require a fresh verified principal and explicitly allow the `retryProviderCleanup` action in the deployment's session management policy. Each call processes up to eight matching families. The operation can include multiple users. It never restores access or returns a refresh token.

```ts
const state = await auth.sessions!.retryProviderCleanup(operator, clientId, { signal })
```

```ts
const state = yield* service.sessions!.retryProviderCleanup(operator, clientId)
```

```go
state, err := auth.Sessions().RetryProviderCleanup(ctx, operator, clientID)
```

Schedule retries through the product's existing job runner. Do not broaden a failed single-session cleanup to a global sign-out. The [[review/identity/sessions|session contract]] explains the boundary and the immutable cutoff.

## Supported human sign-in methods

The bound human interface implements password sign-in, verified email registration and recovery, explicit workspace enrollment, configured tenant SAML/OIDC, and browser, native and CLI session controls. The local browser probe exercises real Chromium callbacks, separate public registrations, disabled-factor refusal and device logout across the TypeScript Promise, Effect and Go workers. The enterprise fixture exercises both protocols and independently administered SCIM directories. The browser proof uses issuer-generated verification/reset codes through a private test API. Production email delivery needs its own integration.

This human sign-in profile excludes SMS, phone-only enrollment, passkeys and generic social sign-in buttons. See the separate guides for [[guides/v06-agents|agent credentials]] and [[guides/v06-delegation|delegated sessions]]. A provider setting alone cannot enable an unsupported factor or bypass strict SSO. [[review/delivery/scenarios|Acceptance matrix]]

## Run the local browser proof

From the repository checkout, use Node 24, pnpm 12.10.1, Go 1.24 or newer, OpenSSL and a running Docker engine. The probe starts its own pinned services, builds the Go worker, opens product-rendered screens and disposes of the lab when it finishes.

```sh
nvm use
pnpm install --frozen-lockfile
pnpm exec playwright install --only-shell chromium
pnpm run build
node tests/identity/browser/probe.mjs
```

On Linux runners missing Chromium system libraries, add `--with-deps` to the browser installation. The browser probe runs against disposable infrastructure. Verify your own callbacks and delivery configuration before production cutover.
