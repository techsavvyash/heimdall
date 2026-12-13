---
title: Phase 4 · Policy, resources and outbound authorization
date: 2026-12-13
---

[[review/delivery/plan|Delivery plan]] · [[guides/access/permissions|Check permissions]] · [[guides/access/roles|Manage roles]] · [[guides/resources/index|Grant resources]] · [[guides/agents/outbound|Guard external calls]]

## A menu stays open while membership changes

A signed-in Ledger member opened a menu with approval permission. Another process removed the member from North. Submitting the old menu failed immediately and left the invoice and its jobs unchanged. South still served that user's invoice. The product checked the request again at the point of use.

```mermaid
sequenceDiagram
    participant A as Ledger process A
    participant G as OpenFGA
    participant D as Managed audit database
    participant B as Ledger process B
    A->>D: Commit parent and item requests
    A->>G: Check eligible permissions in chunks
    G-->>A: Correlated outcomes
    A->>D: Record outcomes and workspace revision
    A-->>A: Display the approved actions
    B->>G: Remove North membership
    B->>D: Confirm removal and close membership generation
    A->>G: Check a new North request
    G-->>A: No membership
    A->>D: Commit denial
    A-->>A: Leave business data unchanged
    A->>G: Check the independent South membership
    G-->>A: South access remains
```

## What ran

The [test harness](https://github.com/techsavvyash/heimdall/blob/ae0061a32d2d44bb9053889579aea3a4d90fb744/tests/identity/policy.mjs) ran two independent application processes in each ordered pairing of TypeScript and Go. ZITADEL authenticated the principals. Separate OpenFGA stores and PostgreSQL databases isolated Ledger, Support and a second Ledger environment. The same product record identifier appeared in more than one workspace.

| Scenario | Observable result |
| --- | --- |
| P1 · Permission snapshots | Forty actions matched individual checks for two actors. Seven-item chunks covered all forty actions. Reordered responses worked. Missing, duplicated, unexpected and invalid results withheld the snapshot. Reducing the audit budget blocked the provider request and left no child reservation. |
| P2 and P7 · Portable policy | The shared fixtures covered native builders, JSON and YAML, subject selection, integer limits and millisecond precision. Live expense checks combined a product amount with an actor-specific resolver. A missing fact could not supply an approval. |
| P3 · Workspace roles | Two writers submitted separate requests for the same role change at one revision. One committed. The stale revision failed. A second workspace retained its original policy. An uncertain write suspended dependent reads until recovery. |
| P4 and P8 · Managed resources | A controlled intermediary delayed real graph writes and dropped replies. Recovery required product authorization and evidence that earlier writers had stopped. Other workspaces remained available. Discovery and direct checks followed the same grants. |
| P5 · Member directory | [The identity run](evidence/v06-identity) covers paginated human and agent memberships. The identity job ran again on this revision. |
| P6 · External calls | A counting HTTP receiver observed no dispatch after the account, target, connection generation, payload, facts or resource incarnation changed. Missing approval, stale authentication, a mismatched task and an injected audit failure also blocked dispatch. The successful call reached the approved destination. |
| P9 · Expiry and reuse | Membership removal ended the old grant. Rejoining did not revive it. A replacement resource with the same business ID needed its own grant. The product recorded consumption only after its own confirmation. |
| P10 · Product isolation | A credential from a different product or environment failed. A valid Support identity required its own workspace grant. A fixed-workspace integration refused substitution. A client without a required verified scope could read but could not approve. |

## Evidence on the tested revision

[Source revision](https://github.com/techsavvyash/heimdall/commit/ae0061a32d2d44bb9053889579aea3a4d90fb744) · [Branch checks](https://github.com/techsavvyash/heimdall/actions/runs/49013999226) · [Pull request checks](https://github.com/techsavvyash/heimdall/actions/runs/49014004138)

The local candidate, each GitHub job for this matrix and the private Railway worker produced matching totals. The database observer paired every requested decision with a terminal event and found a SIEM queue entry for every event in the Ledger policy matrix.

| Measurement per run | Count |
| --- | ---: |
| Public worker calls checked | 2452 |
| Decisions with matching outcomes | 3060 |
| Durable events with SIEM outbox entries | 7732 |
| Policy mutation events | 236 |
| Complete 40-action snapshots | 28 |
| Incomplete 40-action snapshots withheld | 16 |

The workspace gate passed 2643 TypeScript tests and reported 166 environment-dependent skips. Separate live suites exercised the storage and provider cases. The gate ran uncached Go race tests, package checks and the Quartz build covering 324 diagrams. A consumer compiled 13 TypeScript and eight Go examples from the four guides. All eight storage stages and 26 checks of the private worker's result handling passed. The v0.5.0 migration test passed against PostgreSQL 18.6. The offline key rotation and restore test passed against PostgreSQL 17.11. The local identity rerun matched the private worker’s 1026 calls. Browser tests passed for Promise to Effect, Promise to Go, Go to Effect and Go to Go, including email signup, recovery, refusal, expiry and device logout.

A separate [audit history test](https://github.com/techsavvyash/heimdall/blob/ae0061a32d2d44bb9053889579aea3a4d90fb744/tests/integration/audit-capacity-backfill.py) passed all 40 checks, including restoration of a pending decision, retry after a lost commit response and recovery from the other SDK. The run identifier was `heimdall-capacity-backfill-3c308993a6ac45489f453bd9616b689d`. It used an isolated 4 GiB memory volume for the database. Only the disposable storage location changed.

## What the earlier runs caught

A snapshot initially opened a separate transaction per receipt. A 40-action request could exceed the request deadline under load. The managed PostgreSQL adapters now commit one group of child requests and one group of completions. They verify the individual receipts. The original deadline remains in force.

The initial disposable database also had too little headroom for the largest supported snapshot and for the full history across four pairings. The test now budgets for both, then reduces available capacity in a controlled case. Both SDKs verified rollback, exact retry, a 256-action group and refusal above the limit. See [[guides/operations/audit#budget-for-batches|capacity sizing]].

An earlier browser and service-fault run caught a compatibility regression. A competing membership change returned `unavailable` during recovery on the older unbound API. That API once again reports `forbidden`. The bound v0.6 profile reports `unavailable` while the workspace state is unsettled. Both refuse the competing change and preserve the original operation for recovery.

A separate local run stopped while cleaning up a temporary workspace database. The local Docker disk reported no free space, and concurrent test databases also failed to start or migrate. The retries used fresh isolated databases, one suite at a time. The SDK deadlines and pass criteria stayed the same.

## Railway verification

| Deployment | Observations |
| --- | --- |
| Private qualification worker `c7f4899c-2512-4a1e-a404-d4f3e069df51` | Issuer checks, 19 binding checks per pairing, 1026 human identity calls, 1678 authority calls and the complete policy matrix passed. |
| [Ledger](https://reference-ledger-verification.up.railway.app/healthz) `9634e006-7137-49c0-94eb-7031995af156` | Verified deployment and health, HTTP 401 for an anonymous protected route and HTTP 303 with S256 PKCE at login. |
| [Support](https://reference-support-verification.up.railway.app/healthz) `e1a20719-6b74-43de-8bd3-63a218c63e93` | Verified the same checks against the second application. |

The two reference services exercised their public health and sign-in boundaries. The isolated qualification worker ran the policy assertions. This phase checked the durable SIEM outbox. Delivery to a receiver, outage recovery and the operational guides have their own Phase 5 gate.

## Reproduce locally

Use Node 24, the pinned pnpm version, Go, Docker and Chromium from the workspace setup instructions.

```sh
pnpm install --frozen-lockfile
pnpm run check
pnpm run test:authority:storage
node --test tests/issuer/process-stack.test.mjs
HEIMDALL_PROBE_PINNED_ADMIN=1 HEIMDALL_PROBE_SDK_RECOVERY=1 python3 tests/integration/postgres-records.py
pnpm run test:policy
pnpm run test:functional
pnpm run test:identity
pnpm run test:identity:browser
python3 tests/integration/v06-contract-migration.py
python3 tests/integration/key-rotation.py
python3 tests/integration/audit-capacity-backfill.py
```

The additional recovery probe rotates access to one disposable OpenFGA replica. Its operator supplies the quiescence evidence. Each deployment still needs a trusted way to establish that old writers and requests have drained.

The tests create disposable products and fixtures. Keep deployment credentials out of the test environment. These checks qualify one implementation phase for the planned paired release.
