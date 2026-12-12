---
title: "Integration and tooling"
aliases:
  - design/explorations/v06/adoption
---

[[review/index|Review]]  /  [[review/delivery/index|Section overview]]

## One workspace, minimal wiring

1. Register one product and environment, client and audience. Provision the pinned OpenFGA model and seed one workspace using the existing authorized onboarding path. Keep owner bootstrap credentials out of the request process.
2. Construct the SDK once with the trusted deployment, manifest, credentials and durable storage. Configure a fixed workspace ID in backend configuration. Use the normal sign-in flow. No workspace picker or discovery call is necessary.
3. At the API boundary extract the access token, verify the principal and enforce the intended action. Ignore caller-provided workspace overrides. Existing strict SSO policy still applies if configured.

```typescript
// Application startup
const tenant = auth.tenant(config.workspaceId)

// Protected handler
const actor = await auth.tokens.verify(token, { signal })
await tenant.require(actor, "document.read", { signal })
return documents.list(config.workspaceId)
```

```go
tenant := auth.Tenant(cfg.WorkspaceID)
actor, err := auth.Tokens().Verify(ctx, token)
if err != nil { return err }
if err := tenant.Require(ctx, actor, "document.read"); err != nil { return err }
return documents.List(ctx, cfg.WorkspaceID)
```

The product still scopes its data query. For a multi-workspace product, replace the configured ID with the selected workspace and use that same value in the data query. Discovery helps present choices. It cannot authorize the request. Map unauthenticated calls to sign-in, forbidden actions to access denied and dependency failures to a retryable error. Never render an unavailable directory as empty.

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

**Required for v0.6.0** Ship both deployment options alongside the SDKs. The paths, commands and defaults below are proposals. The current verification Compose files are test infrastructure. The developer stack and chart remain to be implemented.

| | Docker Compose | Helm |
| --- | --- | --- |
| Intended use | Local development and integration CI | Kubernetes environments |
| Proposed path | `deploy/local/` | `deploy/helm/heimdall/` |
| Identity and authorization | Pinned ZITADEL API, Login and OpenFGA | Same tested versions, with configurable service endpoints |
| Database | Local PostgreSQL with separate databases and roles | Existing PostgreSQL by default, separate databases and credentials |
| Sample data | Explicit, repeatable seed command | No example identities or workspaces by default |
| Application | Run the chosen TS or Go example separately | Product deploys its own backend with the embedded SDK |

### Docker Compose

Proposed commands from `deploy/local/`.

```sh
docker compose up -d
pnpm run seed
```

Use pinned ZITADEL, OpenFGA and PostgreSQL with isolated local data and least-privilege service credentials. Bind local interfaces only. Wait for readiness and migrations. Generate disposable credentials in ignored local files. Seed an example product, fixed workspace and one test identity per declared role. Rerunning seed checks existing state and reports drift. Require a separate explicit reset for deletion.

A successful smoke test signs in through the real browser flow, allows a reader to view a document, denies publishing, changes membership and verifies the next request and corresponding durable audit. Repeat against both backends. Add an optional second workspace to exercise isolation.

### Helm chart

Proposed installation from the repository root after supplying deployment-specific configuration.

```sh
helm upgrade --install heimdall ./deploy/helm/heimdall \
  --namespace identity --create-namespace \
  --values ./values.local.yaml
```

- Install the shared infrastructure once per environment. Onboard multiple products with separate ZITADEL projects and OpenFGA stores. Adding a workspace requires no new Helm release.
- Configure a public issuer, TLS and login routes. Keep OpenFGA and database access internal. Reference existing Kubernetes Secrets for credentials and stable key material. Never regenerate keys on routine upgrades.
- Run service migrations with explicit ordering and readiness checks. Keep product-owned SDK storage migrations under the product deployment's control. An application can use its existing PostgreSQL server with isolated databases and least-privilege roles.
- Document backup, recovery and upgrade prerequisites. Block an incompatible migration and preserve persistent data. A Helm rollback alone cannot reverse database changes.

**Release evidence** Exercise clean Compose startup, seed replay and restart. Lint and render the chart, install it in a disposable Kubernetes cluster, verify readiness, repeat the upgrade and confirm existing identities and permissions survive. Run the same TS and Go sign-in, denial, membership revocation and audit smoke tests against both environments. Verify the Kubernetes default creates no demo users.

## In-memory product tests

**Required in both SDKs** Developers must be able to test their application code in memory without starting ZITADEL, OpenFGA or PostgreSQL. The separate testing entry points and examples below are proposed API shapes. Give each test its own state. Provide a manifest, scoped identities, memberships, client context, fake clock and injected dependency failures. No production token parser accepts test identity strings. Never switch to this implementation by environment fallback.

```typescript
const fake = createTestHeimdall({ manifest, members, clock })
const actor = await fake.authenticate("reader", { signal })
const allowed = await fake.tenant("north").can(actor, "document.read", { signal })
```

```go
fake := heimdalltest.New(t, manifest, members, clock)
actor, err := fake.Authenticate(ctx, "reader")
if err != nil { t.Fatal(err) }
allowed, err := fake.Tenant("north").Can(ctx, actor, "document.read")
if err != nil || !allowed { t.Fatal("reader should have access") }
```

### Test a protected product operation

Suppose the product manifest grants a reader document.read but withholds document.publish. Inject the test SDK into the same application service used by the real handler. The product supplies the service and repository spy. Verify both the refusal and the absence of a write.

```typescript
const save = vi.fn()
const documents = createDocumentService(fake.tenant("north"), { save })
await expect(documents.publish(actor, "doc-1", { signal }))
  .rejects.toMatchObject({ code: "forbidden" })
expect(save).not.toHaveBeenCalled()
```

```go
repo := &recordingRepository{}
documents := newDocumentService(fake.Tenant("north"), repo)
err = documents.Publish(ctx, actor, "doc-1")
if !errors.Is(err, ErrForbidden) { t.Fatalf("expected product denial, got %v", err) }
if repo.writes != 0 { t.Fatal("a denied request wrote data") }
```

Here forbidden and ErrForbidden are the example product's errors. Repeat with an authorized publisher and expect one write. Then simulate a dependency failure and verify the product returns an unavailable error and performs no write.

Run common behavioral fixtures for authenticate, roles, can, require, snapshots, denial and error distinctions. Require unsupported policy constructs to fail explicitly. Test doubles cannot certify issuer validation, database durability, graph consistency or provider revocation. Those require real integration tests.

## Upgrade and distribution

Migrate or disable every profile that cannot enforce immediate revocation before cutover. Delegation stays disabled without explicit product depth and lifetime limits. Follow the [[review/contracts/state|migration rehearsal]] before changing model or writer versions. Verify npm namespace permissions and Go module resolution with installed consumers. Publish one matching version, checksummed archive, changelog, compatibility statement and rollback notes.

[[review/delivery/scenarios|Next · Acceptance scenarios]]
