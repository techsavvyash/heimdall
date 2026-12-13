---
title: v0.6.0 verification setup
date: 2026-12-12
---

[[review/delivery/plan|Delivery gates]] · [[review/delivery/validation|Test strategy]] · [Integration PR](https://github.com/techsavvyash/heimdall/pull/92)

The setup checks run against the existing v0.5.0 SDK behavior. They establish the harness for the [v0.6.0 work](https://github.com/techsavvyash/heimdall/issues/70). The new SDK behaviors have their own phase gates.

## What ran

The [integrated build](https://github.com/techsavvyash/heimdall/commit/9a0245e1cd1965fb46b5a43117c0b2f09db9c965) combined four independently reviewed branches. Tool versions were Node 24.13.1, pnpm 12.10.1 and Go 1.26.11. The full workspace check passed 1,841 Vitest tests with 155 conditional skips, the uncached Go race suite, packaging, the docs build and 311 rendered Mermaid checks. The [branch run](https://github.com/techsavvyash/heimdall/actions/runs/48968672603) and [PR run](https://github.com/techsavvyash/heimdall/actions/runs/48968675454) each passed five jobs, including service faults, the issuer and browser harness and PostgreSQL 17 and 18 migration checks.

| Issue | Repeatable check | Result |
| --- | --- | --- |
| [#71](https://github.com/techsavvyash/heimdall/issues/71) | `pnpm run check:acceptance` | 30 scenario IDs, 146 cases, ten inventory tests. Removing one Go → TypeScript result failed comparison. A synthetic candidate could not qualify |
| [#72](https://github.com/techsavvyash/heimdall/issues/72) | `pnpm run test:issuer` | Two fresh databases with ZITADEL 4.19.4 and PostgreSQL 17.11. Cleanup after success and an injected failure |
| [#73](https://github.com/techsavvyash/heimdall/issues/73) | `pnpm run test:functional` | Real Chromium, Ledger on TypeScript and Support on Go, pinned issuer, PostgreSQL and OpenFGA 1.22.0. Changing the expected browser result to 403 for an allowed write failed at that exact assertion |
| [#74](https://github.com/techsavvyash/heimdall/issues/74) | `pnpm run check:boundaries` and `pnpm run check` | Six boundary tests cover public exports, direct source and private chunk imports, malformed code and SDK dependencies on product code. Hooks passed in linked worktrees |

The [inventory and evidence format](https://github.com/techsavvyash/heimdall/tree/9a0245e/tests/acceptance) expands into **942 to 950 required results** depending on SMS and SPIFFE. That number describes the final qualification obligation. Setup does not award passes for unimplemented scenarios.

## What the browser proved

The [test driver](https://github.com/techsavvyash/heimdall/tree/9a0245e/tests/functional) uses a separate Login API client to complete a verified fixture session. Chromium follows the product callback with a binding cookie and keeps the resulting secure session across changes. A run-specific certificate stays in the test processes. Neither product receives the bootstrap or Login API credentials.

```mermaid
sequenceDiagram
    participant B as Browser
    participant P as Product with SDK
    participant F as OpenFGA
    participant D as PostgreSQL
    participant T as Test driver
    B->>P: Submit before membership
    P-->>B: 403
    T->>D: Confirm original row version
    T->>P: Grant and assign write access
    P->>F: Update relationships
    B->>P: Submit with original session
    P->>D: Commit allow receipt and business update
    P-->>B: 204
    T->>D: Check updated version and actor
    T->>P: Remove membership
    P->>F: Delete scoped relationships
    P-->>T: Confirmed
    B->>P: Retry immediately
    P-->>B: 403
    B->>P: Read unaffected Globex workspace
    P-->>B: 200 with only its record
    T->>D: Verify unchanged row and denial receipt
```

Run `heimdall-records-80bb4787e6c64885859be5fa5e4b9115` matched 52 Ledger and 51 Support authorization requests to their terminal events for the inspected actor. A failed audit append prevented the write. A different request already authorized before removal could complete after its row lock was released. The first new decision after confirmed removal denied the same browser with no delay or retry. Support refused a Ledger bearer with 401 and accepted its own credential.

Each product had one process for its browser writes. The same-language replica and cross-language writer/reader matrix, hosted login, agent isolation and enterprise regression cases still need their named proofs.

## Provider findings

On separate initial runs the first machine issuance after removing its key returned 400 once and 200 once. Both reached refusal, but previously issued access remained active. The integrated repeat returned 400 twice. The issuer accepted a repeated signed machine assertion. Both web and native refreshes could mint active access after the provider session was deleted. The [[review/contracts/provider-trial|binding and cutoff contract]] therefore requires a live backend check independent of upstream cleanup.

## Railway verification

The two verification services ran the tested commit. An external check compared the actual deployment IDs to the expected ones, verified anonymous rejection, and checked the 303 redirect for separate client registrations, correct callback origin, S256 and secure binding cookies.

| Service | Deployment | Workspace without a session | Start sign-in |
| --- | --- | --- | --- |
| Ledger | `27fc2421-40d6-449c-9e7d-494acfe21975` | 401 | 303 |
| Support | `66f75205-686f-4a15-826f-9a938c1da2d8` | 401 | 303 |

The shared verification issuer's original login and bootstrap credentials expired on December 11. These external checks stop at the redirect. Authenticated browser observations above came from the disposable local stack.
