---
title: Phase 2 · Identity and workspace lifecycle
date: 2026-12-12
---

[[review/delivery/plan|Delivery plan]] · [[guides/identity/index|Integration guide]] · [Tested source](https://github.com/techsavvyash/heimdall/commit/201888de1cba625bd45a22886f3c07c39f799d9d) · [Draft PR](https://github.com/techsavvyash/heimdall/pull/92)

## A returning employee gets a new approval

A customer administrator disabled an account while the user had an unfinished sign-in. After cleanup, the administrator approved reactivation with a different role. The old session, refresh grant, previously verified principal and unfinished flow all failed through Heimdall. The stale flow consumed **zero** approvals from the new activation. A new flow added the approved role once.

```mermaid
sequenceDiagram
    participant U as Employee
    participant A as First SDK process
    participant S as Shared database
    participant B as Second SDK process
    participant F as OpenFGA
    U->>A: Start sign-in under the first approval
    B->>S: Commit deactivation and subject cutoff
    B->>F: Remove the managed membership
    B->>S: Confirm cleanup and prepare the new activation
    B->>S: Release with the approved enrollment set
    A->>S: Finish the older sign-in
    S-->>A: Refuse the stale generation
    A-->>U: Sign in again
    U->>B: Complete a fresh sign-in
    B->>S: Verify current approval and reserve the mutation
    B->>F: Grant only the current role
    B->>S: Confirm and audit the operation
```

The durable key follows the approved activation. Correcting an external identifier or changing a role mapping does not create a new approval. If the membership write was already admitted, a pending operation prevented cleanup. Cancelling an operation that had never been dispatched allowed cleanup to proceed. The PostgreSQL worker also compares the observed generation under the same subject lock when it reserves the managed operation. This closes the interval between reading the directory and admitting an update. No database lock is held across the provider call.

## Which guarantees were exercised

The public SDK lab runs TypeScript to TypeScript, TypeScript to Go, Go to TypeScript and Go to Go. In the TypeScript pair, one process consumes the Promise API and the other uses Effect. The lab inspects stored operations, OpenFGA relationships, membership pages, decision records, SIEM outbox rows and session cutoffs independently of the SDK response.

| Scenario | What the test verified |
| --- | --- |
| I1, I7, I8 · Product screens and devices | Real Chromium product screens, email verification and recovery. A cancelled, expired, replayed or mismatched callback failed. Native and CLI sign-ins used S256 PKCE. A disabled factor created no account or session. |
| I2 · Enrollment | Public sign-in granted no workspace membership. Invitation recipient and role changes were checked. Exact-domain and SCIM admission required current evidence. Duplicate admission did not repeat the managed grant. |
| I3 · Enterprise directories | Each of the four SDK pairs ran the full lifecycle with SAML, then with OIDC. Independent directories had subjects sharing an email. An authorized SCIM name update left exactly one enrollment operation. A new authorization receipt confirmed continued access. The reader could not disable an account or read the other directory. A valid grant in the other workspace could not substitute for its required SSO proof. A historic activation could not reactivate access. |
| I4 · Runtime policy | Two simultaneous authorized edits produced one commit and one conflict. An unauthorized change and a value outside the product range were refused. The next request to North required authentication on all three clients. South stayed usable. Background refresh kept the existing deadlines. |
| I5, I6 · Revocation | The first peer check and refresh after a committed cutoff failed. Revoking a session, user or client preserved unaffected sessions. An old operation replay preserved newer logins. Missing receipt storage rolled the cutoff back. A missing authoritative store blocked checks and refresh. |
| P5 · Directory | The SDKs paged the same owner, two other humans and a product-registered agent. The product supplied the logical agent reference. Only humans returned names. Both plain and enriched requests rejected copied or corrupt cursors, stale reader access and graph outages. Removing the reader blocked the next page even when enrichment was unavailable. See the [directory checkpoint](evidence/v06-membership-directory). |

The browser proof uses real issuer-generated verification codes with a test delivery channel. Device storage uses private files in a disposable directory. SMTP delivery, a native keychain and customer-specific UI design require separate product tests. The customer federation fixture is used only in tests. ZITADEL is the single required issuer in a product deployment.

## Why a local cutoff matters

On the pinned issuer, we observed a successful revocation response for an older refresh token while its replacement could still be used. Deleting the original login session also did not reliably end the refresh grant. The SDK checks the original provider session and the committed local cutoff. A delayed refresh cannot revive an older family. A lost provider reply leaves the upstream result explicitly uncertain. The [[review/identity/sessions|session contract]] describes the three cleanup outcomes.

## Limits of this checkpoint

Two earlier local enterprise runs stopped at the final sign-in exchange after reactivation, once with SAML and once with OIDC. One returned `unauthenticated` where the role-policy replay expected a conflict. The harness had other database and identity labs running concurrently. The cause remains unconfirmed. Those attempts were excluded. A separate diagnostic ran 16 Go and TypeScript directory lifecycles and 160 exchanges. The isolated unmodified run and both Linux CI jobs verified every protocol and SDK pairing. Repeat this workload under controlled load for release qualification. The release gate rejects inconsistent attempts.

## Reproduction and evidence

```sh
nvm use
pnpm install --frozen-lockfile
pnpm run check
pnpm run test:issuer
pnpm run test:bindings
pnpm run test:sessions
pnpm run test:identity
pnpm exec playwright install --only-shell chromium
pnpm run test:identity:browser
sh tests/integration/membership-directory-local.sh
python3 tests/integration/postgres-records.py
```

Follow the [isolated customer-directory instructions](https://github.com/techsavvyash/heimdall/blob/201888de1cba625bd45a22886f3c07c39f799d9d/tests/identity/enterprise/README.md) to run SAML, OIDC and SCIM locally or in the Linux CI lab.

An earlier [CI run](https://github.com/techsavvyash/heimdall/actions/runs/48986117609) failed on the first attempt to use a newly added machine key. A first revision of the fixture assumed that an empty result always includes an array. The pinned issuer can omit that field, which we reproduced locally after the Railway worker failed. Setup now waits for the read-only search to return the expected key, user and organization. It never retries the sign-in. We discarded the restarted run and required a fresh deployment.

The [branch checks](https://github.com/techsavvyash/heimdall/actions/runs/48987911986) and [pull request checks](https://github.com/techsavvyash/heimdall/actions/runs/48987916115) passed on the same source revision. The local workspace gate passed 2052 Vitest tests with 158 skips. The uncached Go race suite, installed TypeScript consumer checks, build and Mermaid checks passed. Database and service cases were exercised separately. The candidate uses ZITADEL 4.19.4, OpenFGA 1.22.0 and PostgreSQL 17.11 and 18.6 in separate test configurations.

| Railway service | Deployment | Verified behavior |
| --- | --- | --- |
| Private qualification worker | `9fc2676b-72de-495f-8c3e-0bb5d1011863` | Two fresh issuer runs, 19 binding checks per SDK pairing and 1026 public SDK calls across four process pairings and three client profiles |
| [Ledger](https://reference-ledger-verification.up.railway.app/healthz) | `83c04b8c-07eb-4bc6-b5f2-1ceb64ebdc6b` | Exact deployment, healthy response, 401 for anonymous access, 303 sign-in redirect and S256 challenge |
| [Support](https://reference-support-verification.up.railway.app/healthz) | `fe650d45-29a8-47a4-9408-f071fade3f27` | Same checks using a distinct registered client and callback |

The private Railway worker used a disposable database. The public reference apps were smoke-tested. Browser interaction, simulated customer federation, contested writes and the provider cleanup failure drills ran locally and in CI. This phase validates the human identity and membership APIs. Agent authority, the production upgrade rehearsal and publication have their own gates.
