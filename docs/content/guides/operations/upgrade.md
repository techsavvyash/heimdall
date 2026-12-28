---
title: Upgrade to v0.7
---

**Already on 0.6.x?** [Install the 0.7.0 packages](operations/upgrade#select-and-verify-the-paired-artifacts) and check the [Effect peer dependency](sdk/effect#match-the-host-runtime) for TypeScript. Keep the same database schema, session protocol and OpenFGA model. Existing sign-in calls continue to work. You can adopt the [PKCE helpers](identity/devices) independently.

To accept OAuth access tokens, configure the [protected resource](identity/oauth) separately from your sign-in project. Verify that your issuer returns the exact URL audience and that your backend can associate each grant with its approved workspace and session. Keep using session handles for existing session routes.

When upgrading from v0.5.0, update all the TypeScript and Go backends serving the product together. Both SDKs run inside the product process and share the approved ZITADEL project, OpenFGA model and PostgreSQL state for that product and environment. Separate products or environments have their own audiences, stores and session key rings.

Review the [release notes](operations/releases) and [download the paired SDKs and tools](https://github.com/techsavvyash/heimdall/releases/tag/sdk/go/v0.7.0).

## Plan for immediate revocation

After a local revocation commits, the first subsequent protected request or refresh must refuse the affected credential, even if the issuer still accepts it. Unaffected families or credentials keep their access. A request already authorized before the cutoff may finish. If the SDK cannot read current authoritative state, protected work fails closed. Inventory every ingress and background consumer before rehearsing the upgrade.

| Existing integration | Required action for v0.7.0 |
| --- | --- |
| Browser cookie or token issued by the v0.5.0 browser adapter | Move sign-in to the headless steps, clear the old credential at cutover and require fresh login for a bound session. Register exact callback URLs. |
| Standalone issuer bearer token, including in a service or script | Migrate the caller to a supported bound credential and authenticate it at each product request. Disable the route for callers that cannot supply verifiable session or execution evidence. |
| Native or CLI client | Use a distinct public code registration with S256 PKCE, an exact callback and explicit absolute and idle limits. Store the issued opaque handle in device-protected storage. |
| Service account used by multiple agent instances | Register a logical agent and separately revocable slots. The issuer setup requires one ZITADEL machine account and one eligible RSA key per slot. Verify the client, workload and execution through a trusted backend before using the agent credential. |
| Delegated or queued work | Configure positive maximum depth and lifetime, bind the exact approved task and revalidate at dispatch. Reject a missing or conflicting mode, credential or grant. |
| Custom session storage or direct graph administration | Use the PostgreSQL bound-session adapter for these identity profiles. Preserve the managed lifecycle gate and reconcile older graph writes before adopting the new managed extensions. |

## Select and verify the paired artifacts

| Component | Target or supported baseline |
| --- | --- |
| TypeScript | ESM package `@techsavvyash/heimdall-sdk@0.7.0`, Node 24 or newer. The Promise API and the `/effect` entry point use the same enforcement. Both require [a compatible Effect runtime](sdk/effect#match-the-host-runtime) (`>=4.1.4 <4.3.0`). |
| Go | Module `github.com/techsavvyash/heimdall/sdk/go` at tag `sdk/go/v0.7.0`, Go 1.24 or newer. |
| Services | PostgreSQL 17.11, OpenFGA 1.22.0, ZITADEL and Login UI 4.19.4. Use the image digests in `deploy/verification/versions.json` and the deployment files. |
| Deployment | Docker Compose v2 or the Helm chart `heimdall` 0.6.0 on Kubernetes 1.27 or newer. |

### TypeScript

Install the versioned GitHub tarball directly, or download and verify it first. Commit the updated lockfile and run `npm ci` in CI.

```sh
npm install https://github.com/techsavvyash/heimdall/releases/download/sdk/go/v0.7.0/techsavvyash-heimdall-sdk-0.7.0.tgz
```

For a local file dependency, download the same archive from GitHub and verify its checksum before installation. Keep the tarball available at the same relative path in every build.

```sh
release=https://github.com/techsavvyash/heimdall/releases/download/sdk/go/v0.7.0
archive=techsavvyash-heimdall-sdk-0.7.0.tgz
curl -fL -o "$archive" "$release/$archive" &&
curl -fsSL "$release/SHA256SUMS" | awk -v file="$archive" '$2 == file' | shasum -a 256 -c - &&
npm install "./$archive"
```

### Go

Install the SDK in your application module. Install the operator commands separately on the host that performs migrations and key management.

```sh
go get github.com/techsavvyash/heimdall/sdk/go@v0.7.0
go install github.com/techsavvyash/heimdall/sdk/go/cmd/heimdall-migrate@v0.7.0
go install github.com/techsavvyash/heimdall/sdk/go/cmd/heimdall-keys@v0.7.0
```

### Check the installed versions

Run each command on the host where you installed it. Each prints `0.7.0` without opening the database or starting provisioning.

```sh
./node_modules/.bin/heimdall-setup --version
heimdall-migrate --version
heimdall-keys --version
```

## Change the product request path

Keep using `createHeimdall` or `heimdall.New`, along with the tenant, resource and managed workspace APIs. Configure the PostgreSQL adapter with `boundSessions` or `BoundSessions` and the applicable identity options. Share the same protected ring of 32-byte keys and active key ID across replicas of the deployment. Provide the issuer project audience, separate ZITADEL API audience and Login API credential. The backend resolves the client and workspace from trusted routing.

| Boundary | TypeScript | Go |
| --- | --- | --- |
| Start or advance sign-in | `signIn.begin`, `signIn.advance` | `SignIn().Begin`, `SignIn().Advance` |
| Authenticate the opaque session for this request | `authenticate` | `Authenticate` |
| Verify the current workspace permission | `tenant(id).require` | `Tenant(id).Require` |
| Refresh a human session | `sessions.refresh` | `Sessions().Refresh` |
| Revoke a family, subject or client | `sessions.revoke`, `revokeAll`, `revokeByClient` | `Sessions().Revoke`, `RevokeAll`, `RevokeByClient` |

The sign-in callback supplies an opaque `handle`, its verified `clientId` and a `sessionId` for management. The browser retains the credential in an HttpOnly, Secure cookie or product-owned server-side session. Device clients keep the handle in OS-protected storage. On each request, check identity and permission before accessing business data. Use the same verified workspace in the data query.

```typescript
import {
  HeimdallError,
  type Heimdall,
  type SessionCredential,
} from "@techsavvyash/heimdall-sdk";

export async function requireInvoiceRead(
  auth: Heimdall,
  credential: SessionCredential,
  workspaceId: string,
  signal: AbortSignal,
) {
  if (!auth.authenticate) throw new HeimdallError("unavailable");
  const actor = await auth.authenticate(credential, { signal, activity: true });
  await auth.tenant(workspaceId).require(actor, "invoice.read", { signal });
}
```

```go
import (
    "context"

    heimdall "github.com/techsavvyash/heimdall/sdk/go"
)

func requireInvoiceRead(ctx context.Context, auth *heimdall.Client,
    credential heimdall.SessionCredential, workspaceID string) error {
    actor, err := auth.Authenticate(ctx, credential, heimdall.AuthenticateOptions{Activity: true})
    if err != nil {
        return err
    }
    return auth.Tenant(workspaceID).Require(ctx, actor, "invoice.read")
}
```

Use `activity: true` or `Activity: true` for foreground requests that should extend idle time after approval. Keep the request cancellation signal or context. Browser defaults are eight hours absolute and 30 minutes idle. The [SDK setup guide](sdk/index) shows the Promise, Effect and Go initialization and flow wiring.

For logout, use the session's management ID and one stable idempotency key. Record the confirmed local result separately from `providerCleanup`, which can be `pending` or `unknown` even after access is blocked. Preserve the same key on retry. Require explicit management permission for cross-account and client-wide operations. Map `unauthenticated` to sign-in and policy denial to a safe refusal. Surface `unavailable` or `audit_unavailable` as an unavailable request and keep the protected effect blocked.

Configure public, invitation-only, verified-domain or SCIM enrollment within the product's permitted policy bounds. A sign-in by itself grants no workspace role. Keep every tenant's SAML or OIDC organization, provider, policy version and authentication age bound to the target workspace. Resolve the new subject after an account switch, including when two independent directories share an email address. Reconcile managed membership removal before approving fresh SCIM activation. See the [enterprise SSO guide](identity/sso).

## Stage PostgreSQL and cut over

| Database and serving set | Admission |
| --- | --- |
| Ready managed-v5 baseline | The tagged v0.5.0 clients can serve the old deployment. Bound clients refuse startup without protocol 6. |
| v0.7.0 foundation staged on managed-v5 | The source schema and historical checksums remain at protocol 5. Bound clients still refuse. |
| Active reader and writer protocol 6 | Admit the verified v0.7.0 TypeScript and Go binaries with their selected feature readiness checks. The v0.5.0 runtime is incompatible. |
| Interrupted activation, mismatched checksum or read-only primary connection | Keep serving closed until the compatibility gate and feature checks pass together. |

1. Rehearse with a copy of production-shaped data. Verify a recoverable backup of the PostgreSQL, ZITADEL and OpenFGA state and the keys needed to open it. Record the current issuer, model ID, manifest digest, database history, deployed binaries and service digests. Keep migration, runtime, provider and delivery credentials separate.
2. Use the tagged v0.5.0 migration tooling to reach the ready managed-v5 baseline. Check it with that binary's `heimdall-migrate --status managed-v5` using the intended migration database. Verify the five historical ledger checksums. Follow `contracts/persistence/v06/README.md` and `catalog.json` to stage the pinned foundation and its ledger row in one deployment-owned transaction. Apply additive prerequisites that permit staging while the protocol-6 gate remains closed.
3. Gate affected workspaces and stop admission to all legacy readers and writers, including background refresh, recovery, retention and delivery workers being replaced. Drain their in-flight work and connection pools. Retire the old database role's ability to reconnect and check that an old process cannot use the serving path. Reconcile interrupted operations under their recorded model. Keep scopes with uncertain graph writes gated until every possible writer and outstanding request is quiescent and authoritative readback is complete.
4. Confirm the staged checksum, then publish the protocol-6 markers and matching session ledger entry in one transaction under the deployment lock. Keep product traffic gated while finishing the selected feature migrations. The command `heimdall-migrate --upgrade-managed-generations --writers-drained --sql contracts/persistence/managed/0004.sql` runs against a ready protocol-6 database. A completed operation with matching evidence is the basis for a membership generation. Keep an ambiguous mapping inactive and resolve it through an authorized workflow.
5. Check the bound session and sign-in schemas and their grants. Add the agent and delegation schemas for enabled authority profiles and the role policy or resource schema for each selected managed extension. The feature READMEs under `contracts/persistence/` list the dependencies and grants. Verify each SDK's startup against the writable primary with the serving role. Replace drained processes one at a time while the gates remain shut, then reopen the scopes that pass the checks below.

The staging and activation are explicit deployment operations. The `--writers-drained` flag asserts a drain that the operator has already verified. [Helm](operations/helm) deploys the backing services. You still control the application database migration.

```mermaid
flowchart TD
  A[Verify protocol 5 and recoverable backup] --> B[Stage checksum-pinned foundation]
  B --> C[Gate scopes and drain old processes]
  C --> D[Retire legacy database admission]
  D --> E[Activate protocol 6 and selected schemas]
  E --> F[Start verified TypeScript and Go workers]
  F --> G{Do readiness and cutoff checks pass?}
  G -->|Yes| H[Open verified scopes]
  G -->|No| I[Keep protected work gated]
  I --> J[Recover with protocol 6 and current cutoffs]
  J --> F
```

## Check readiness before opening traffic

- Check each backend and background worker against the same database, manifest and model. Verify that an old binary cannot connect to the new deployment.
- Confirm a new bound session can authorize a scoped request. Commit a cutoff in one process and send the next request and refresh to another. Confirm refusal, an unaffected sibling's success and failure closed during authoritative storage loss. Check a late callback, cross-product or cross-environment use and an old binary's attempted read. For each enabled agent or delegation mode, exercise the matching credential and grant barriers.
- Test strict SAML and OIDC and a currently active SCIM enrollment. Disable the subject, check cleanup and attempt an old activation replay. Verify that separately authorized access in another workspace, directory or product follows its own policy.
- Compare durable requested and completed decisions, operation receipts and SIEM delivery records. Exercise a sink outage and replay with stable event IDs. Check available audit capacity before using large permission snapshots. Confirm that a blocked audit or uncertain managed write prevents protected effects in its scope.

## Recover without reopening revoked authority

After protocol 6 becomes active, keep the gate closed during rollback or restoration. Use a compatible binary set, primary database state and pinned model that together enforce every committed cutoff. Keep legacy admission retired. A Helm rollback can replace workloads, while database restoration is a separate coordinated operation.

Rehearse restoration into an isolated environment. Commit a cutoff after cutover, take a backup that includes the cutoff, then restore only to protocol-6 workers. Reconcile provider identities, graph state, journals, generation bindings and audit delivery before reopening. Verify the old session or execution is refused after restoration, a valid sibling can act, and the persisted cutoff and receipts still agree. If a backup predates a cutoff, recover the missing cutoff and its evidence before serving. If any active generation, uncertain operation or cutoff cannot be established, keep the affected scope closed.
