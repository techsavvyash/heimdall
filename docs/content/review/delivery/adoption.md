---
title: "Integration and tooling"
aliases:
  - design/explorations/v06/adoption
---

[[review/index|Review]]  /  [[review/delivery/index|Section overview]]

## One workspace, minimal wiring

Start with [[guides/v06-deployment|the Documents example]] to run the same product with either SDK. A product with one workspace can keep that ID in backend configuration. No picker or discovery call is necessary.

1. An operator registers the client, provisions its audience and OpenFGA store, and creates the workspace. Keep bootstrap credentials out of the web server.
2. The application configures [[guides/v06-identity|bound sign-in and session storage]] for its client. It holds the session handle in an HTTP-only cookie, checks the request origin for form writes and rejects attempts to change the fixed workspace.
3. A handler authenticates the handle against the registered client and requires the action. Only then does it query the product database with the same workspace ID.

```typescript
// The server selects config.clientId and config.workspaceId.
if (!auth.authenticate) throw new Error("Bound sign-in is required")
const credential = { clientId: config.clientId, handle }
const actor = await auth.authenticate(credential, { signal, activity: true })
await auth.tenant(config.workspaceId).require(actor, "document.read", { signal })
return documents.list(config.workspaceId)
```

```go
credential := heimdall.SessionCredential{ClientID: cfg.ClientID, Handle: handle}
actor, err := auth.Authenticate(ctx, credential, heimdall.AuthenticateOptions{Activity: true})
if err != nil { return err }
tenant := auth.Tenant(cfg.WorkspaceID)
if err := tenant.Require(ctx, actor, "document.read"); err != nil { return err }
return documents.List(ctx, cfg.WorkspaceID)
```

Classify activity on the server. A background refresh should not extend an idle session. For a multi-workspace product, use the selected workspace ID for both the decision and the product query. Discovery helps present choices. It cannot authorize a request. Map unauthenticated calls to sign-in, forbidden actions to access denied and dependency failures to a retryable error. Never render an unavailable directory as empty.

## Durable audit and product-owned views

**Decision for v0.6.0** Defer request-specific custom audit context, SDK audit queries and new custom-event APIs. Existing registered event support remains compatible. Products can build their own interfaces over reliably stored events.

```mermaid
flowchart LR
  R[Decision] --> W{Durable commit?}
  W -->|No| Stop[Block work]
  W -->|Yes| Result[Return decision]
  W -->|Yes| Outbox[(Outbox)]
  Outbox --> Worker[Export worker]
  Worker --> SIEM[SIEM]
  Worker -->|Retry| Outbox
  SIEM --> Product[Product reporting]
```

**Heimdall** commits mandatory security events to durable storage before reporting success. A failed mandatory write blocks protected work. SIEM delivery can recover asynchronously. A decision records authorization, never proof that the business action completed. See the [[design/audit-contract|audit contract]] and [[evidence/phase-6-audit-delivery|existing delivery and custom-event evidence]].

**Product** chooses whether to offer an activity screen, search, filters or reporting. For example, a product can read from a restricted database view or an exported archive in object storage. Scope reads by product, environment and workspace, authorize readers, redact sensitive data and deduplicate replayed events by scoped event ID. Exported data can lag. Keep the internal delivery queue private.

## Docker Compose and Helm

See [[guides/v06-deployment|Deploy Heimdall and run Documents]] for commands, secrets, upgrades and restoration. Both deployments run ZITADEL, Login and OpenFGA. The SDK runs inside the product. Adding a workspace requires no new Helm release.

| Choice | Suitable for | Operator responsibilities |
| --- | --- | --- |
| Docker Compose in `deploy/local` | Local development and integration tests | Generate and retain local keys. Use the fixture overlay and the explicit seed command only in a disposable environment. |
| Helm in `deploy/helm/heimdall` | Kubernetes with existing PostgreSQL | Supply TLS, scoped database roles and stable Secrets. The chart runs ordered provider migrations. The product owns its database migrations. |
| Disposable Kind cluster | Trying the chart with the same Documents example | Start the cluster and explicitly enable the fixture. Stop the cluster only when its data can be discarded. |

### What the integration checks exercise

In a **clean disposable checkout** with Go, Node, pnpm, Docker and Chromium installed, run one of these checks. The Helm check also needs Kind, kubectl and Helm. Each test starts and removes its own deployment. Never point it at an existing stack.

```sh
bash tests/adoption/stack.sh compose
# Or use a separate clean checkout for Kubernetes.
bash tests/adoption/stack.sh helm
```

The tests first check that the stack is ready and has no demo users or stores. They provision Documents and a second test product, Archive, with distinct audiences, stores, session keys and workspaces. Both use the same three accounts. A real browser reads, attempts to publish and tests membership removal and restoration. An independent database connection checks the requested and completed audit records and the queued delivery.

After a Compose restart or a Helm upgrade, replaying setup must preserve credentials, identities, workspaces and grants. A session from Documents must fail in Archive. Each product must accept its own existing sessions through the other SDK. Logging out must invalidate the saved handle even if a browser kept a copy.

## In-memory product tests

TypeScript and Go provide isolated in-memory fixtures for product tests. Configure
predefined manifest roles, workspace memberships, independent human clients,
authentication labels and a deterministic clock. Inject the fixture workspace
into the same application service used by the production handler. Shared
behavioral cases cover authentication, role visibility, permission checks,
snapshots, time boundaries and dependency failures.

See [[guides/v06-testing|Test a protected application service in memory]] for
both package entry points, runnable test patterns and the supported policy
profile. Use the real integration profiles for issuer validation, provider
revocation, graph behavior and durable storage.

Run `pnpm run test:helpers` to exercise installed consumers with external networking disabled, then compare the supported behavior with the same SDK installations against live local providers. The test uses a local Go module proxy built from the committed SDK tree and a freshly packed TypeScript archive. It requires a Git checkout and Docker.

## Upgrade and distribution

Migrate or disable every profile that cannot enforce immediate revocation before cutover. Delegation stays disabled without explicit product depth and lifetime limits. Follow the [[review/contracts/state|migration rehearsal]] before changing model or writer versions. Verify npm namespace permissions and Go module resolution with installed consumers. Publish one matching version, checksummed archive, changelog, compatibility statement and rollback notes.

[[review/delivery/scenarios|Next · Acceptance scenarios]]
