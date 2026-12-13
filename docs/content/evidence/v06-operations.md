---
title: Phase 5 · Audit delivery, recovery and developer tools
date: 2026-12-13
---

[[review/delivery/plan|Delivery plan]] · [[guides/v06-deployment|Run Documents]] · [[guides/v06-testing|Test an application service]] · [[review/delivery/adoption|Integration choices]]

## A receiver accepts the batch and then returns an error

The SIEM receiver stored a batch and responded with HTTP 503. The exporter had no acknowledgement. A new SDK process waited for the retry time, delivered the same events and recorded the acknowledgement. The receiver compared every field with the durable event. It could count each event once using its product, environment and event ID.

```mermaid
sequenceDiagram
    participant A as Product backend
    participant PG as PostgreSQL
    participant W as Export worker
    participant S as SIEM receiver
    participant R as Replacement worker
    A->>PG: Commit decision and queue delivery
    PG-->>A: Confirm receipt
    W->>PG: Claim pending batch
    W->>S: Deliver events with stable IDs
    S-->>W: Store events then return HTTP 503
    W->>PG: Record the retry time
    R->>PG: Claim batch after backoff
    R->>S: Deliver unchanged events
    S-->>R: Acknowledge matching IDs
    R->>PG: Mark delivery complete
```

A failure to record the mandatory local audit event had a different result. Both SDKs returned `audit_unavailable`. The database observer found no business write or queued product job. OpenFGA received no role change and the connector was never dispatched. When the worker lost an acknowledgement after a graph write, the operation retained a recovery reference and the managed gate stayed closed until reconciliation.

## Results for the tested commit

[Source at e77c2aabc87d90b8e3b6c4b99e8b87a9d9c3c1a3](https://github.com/techsavvyash/heimdall/commit/e77c2aabc87d90b8e3b6c4b99e8b87a9d9c3c1a3) · [Branch run](https://github.com/techsavvyash/heimdall/actions/runs/49023727549) · [Pull request run](https://github.com/techsavvyash/heimdall/actions/runs/49023731969)

The local operational run, both GitHub runs and the private Railway worker agreed. Each ran TypeScript to TypeScript, TypeScript to Go, Go to TypeScript and Go to Go using independent processes. These counts describe one run.

| Operational check | Result |
| --- | ---: |
| Public SDK calls checked | 1469 |
| Completed decisions paired with their requests | 1281 |
| Durable events with delivery rows | 3791 |
| Distinct events received and acknowledged | 3791 |
| Additional deliveries with identical content | 332 |
| O1 and O5 case results across the four pairings | 40 |

The [scenario inventory](https://github.com/techsavvyash/heimdall/blob/e77c2aabc87d90b8e3b6c4b99e8b87a9d9c3c1a3/contracts/requirements/v0.6.json) specifies 56 checks for this phase. The 52 local records for O1, O4, O5 and the direct Compose rehearsal matched the declared outcomes, observations and process pairs. They contained 480 distinct redacted receipt references. Both CI runs also ran all four Helm cases and repeated the four Compose cases with the full stack.

The receiver implements the delivery protocol on loopback. Vendor configuration, retention in a customer's SIEM and a customer's own reporting queries require separate checks. A decision records clearance to act. The product records whether its business operation succeeded.

### Membership and ownership recovery

| Interruption | Evidence |
| --- | --- |
| Retry workspace creation or membership import | The original key returned one workspace or one grant. Changing the request under the same key conflicted. An operator needed a bound identity and permission for the target. |
| Add another owner | The grant stayed inside the authorized workspace. |
| Lose a response during ownership transfer | Recovery checked the new owner's grant before removing the old owner. The audit trail retained the uncertain outcome and recovery. |
| Race two changes to the final owners | A conflict preserved an owner. |
| Restart during retirement | The retiring workspace stayed blocked. Its sibling remained usable. |

Every case inspected durable receipts. Discovery used bounded pages and fresh authentication on each call. A candidate returned during an uncertain write still needs a fresh permission check before use.

### Two products on each deployment

The Compose and Helm jobs each started without demo users or stores. An explicit bootstrap provisioned Documents, then the test added Archive on the same issuer with independent audiences, stores, workspaces and session keys. Chromium exercised the two products in both languages. A reader could read, received a denial on publish and lost access on the first read after removal. A publisher kept access. A separate SQL observer checked each decision pair and its queued delivery.

Restarting Compose or upgrading the chart preserved credentials, identities and grants. Every still-valid session failed at the other product. The other language could serve the session at its own product and log it out. Replaying a saved handle after logout failed. The Kubernetes run used a disposable Kind cluster. The local fast pass exercised the APIs directly. The full proxy, Login UI and Kubernetes checks ran in CI.

### Installed consumer tests

The isolated TypeScript tarball and a Go module installed from the committed tree ran the example service with external networking disabled. Both declined unsupported operations. Separate processes using the same installations against the real adapters rejected an in-memory label as a credential. The verifier compared 12 results per language, including time boundaries, permission snapshots, missing identities and storage failures. Both snippets from the [[guides/v06-testing|application test guide]] also ran with the shared manifest.

## Defects caught during integration

- The browser omitted the expected origin on sign-in under the original referrer policy. The pages now send an origin without forwarding callback query parameters. Cross-site form submissions still fail.
- The Go launcher selected an undefined working directory. The checks now start both foreground commands, require a sign-in and verify clean shutdown. Oxlint reports undefined names in the deployment scripts and application examples.
- Under load the seed process reused the owner's identity across two sign-ins. A test delays the second sign-in by 5.1 seconds, beyond the allowed lifetime of an in-flight request. The seed now authenticates the same session again before each operation. The original timeout and operation keys remain in force.

## Railway verification

| Deployment | Observed behavior |
| --- | --- |
| Private qualification worker `f758e5d8-be52-4bc8-83a7-3ee15096b0d8` | Completed the issuer, binding, identity, authority, policy and operational suites. It used disposable PostgreSQL, ZITADEL and OpenFGA data. |
| [Ledger](https://reference-ledger-verification.up.railway.app/healthz) `64d37b2a-aea9-4168-bdbd-dc5469fec209` | Healthy, HTTP 401 on an anonymous protected route and a login redirect with S256 PKCE. |
| [Support](https://reference-support-verification.up.railway.app/healthz) `5367a6b2-929d-4195-a7d0-1c39350e5d26` | Healthy, HTTP 401 on an anonymous protected route and a login redirect with S256 PKCE. |

The separate Ledger and Support browser tests exercised a 403 refusal, a 204 success after grant, a 403 refusal after removal and a surviving read in another workspace. The isolated enterprise job covered upstream SAML, OIDC and SCIM. The two Railway application probes checked the live front doors. The private worker exercised stateful operations.

## Reproduce the checks

The workstation used Node 24.13.1, pnpm 12.10.1 and Go 1.26.11. The branch jobs reported Docker Compose 2.38.2, Kind 0.31.0, Helm 3.22.1 and Kubernetes 1.35.8. The [service pins](https://github.com/techsavvyash/heimdall/blob/e77c2aabc87d90b8e3b6c4b99e8b87a9d9c3c1a3/deploy/verification/versions.json) select PostgreSQL 17.11, OpenFGA 1.22.0 and ZITADEL 4.19.4. Use a clean Git checkout with Docker, then follow the [[guides/v06-deployment|deployment guide]] for the local tools.

```sh
pnpm install --frozen-lockfile
pnpm exec playwright install --only-shell chromium
pnpm run check
node --test tests/issuer/process-stack.test.mjs examples/ledger/documents/*.test.mjs
proof=$(mktemp -d)
HEIMDALL_OPERATIONS_EVIDENCE="$proof/operations.json" pnpm run test:operations
HEIMDALL_OFFLINE_EVIDENCE="$proof/offline.json" \
  HEIMDALL_PARITY_EVIDENCE="$proof/parity.json" pnpm run test:helpers
pnpm run test:functional
```

Run `bash tests/adoption/stack.sh compose` and `bash tests/adoption/stack.sh helm` in separate clean checkouts, one at a time if they share a host. Set `HEIMDALL_ADOPTION_EVIDENCE` to a new file outside each checkout to retain its four redacted observations. Each job uses disposable infrastructure. Do not reuse a developer's data or credentials.

The workspace gate passed 2663 TypeScript tests and reported 166 skips. The uncached Go race suite, package checks and Quartz build passed. The build checked 326 diagrams in the generated HTML. Service-backed cases ran separately. Release qualification, migration rehearsal and publication are tracked in [issue 91](https://github.com/techsavvyash/heimdall/issues/91).
