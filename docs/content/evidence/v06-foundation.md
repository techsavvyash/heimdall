---
title: Phase 1 · Effect, schema safety and revocation
date: 2026-12-12
---

[[review/delivery/plan|Delivery plan]] · [[evidence/v06-contract-migration|Upgrade rehearsal]] · [[review/contracts/effect|Effect example]] · [Integration PR](https://github.com/techsavvyash/heimdall/pull/92)

The [tested source](https://github.com/techsavvyash/heimdall/commit/f23bd237d12b2c2b157497c14b5fca3a999cd754) joins [#75](https://github.com/techsavvyash/heimdall/issues/75), [#76](https://github.com/techsavvyash/heimdall/issues/76) and [#77](https://github.com/techsavvyash/heimdall/issues/77). This phase establishes the shared implementation and the live provider proof. The public session and execution paths still have to enforce the binding on every request in the identity and agent phases.

## A successful refresh arrived after revocation

A fresh ZITADEL instance issued a real refresh response. The driver withheld it until a second SDK process had committed a family cutoff in PostgreSQL. The next check rejected the old handle. Delivering the successful response then failed, even though ZITADEL still reported the new access token active. No propagation delay or retry was allowed. The family revision and previous refresh fingerprint stayed unchanged. A second client and a second user retained access.

```mermaid
sequenceDiagram
    participant R as Reader SDK
    participant P as PostgreSQL primary
    participant Z as ZITADEL
    participant W as Writer SDK
    R->>P: Reserve the current refresh attempt
    R->>Z: Exchange the current refresh token
    Z-->>R: Success held by the test driver
    W->>P: Commit cutoff and durable receipt
    P-->>W: Confirmed
    R->>P: Verify old handle immediately
    P-->>R: Unauthenticated
    R->>P: Complete the delayed refresh
    P-->>R: Unauthenticated and no token update
    R->>P: Verify unaffected sibling
    P-->>R: Verified
```

## What changed for TypeScript consumers

Consumers can use `@techsavvyash/heimdall-sdk/effect` for a scoped layer and typed operations. They can keep the existing Promise imports while migrating. Both use the same identity checks, permission resolution and durable audit. The [[review/contracts/effect|example]] compiles in a clean consumer.

Review reproduced a storage read that ignored its abort signal and kept a fiber waiting. A second reproduction showed that the original error object from an identity adapter could carry diagnostic text to the caller. After the fixes an interrupted scope closed before the held read was released. Both APIs returned a fresh error with the expected category and safe operation reference. A stalled session write returned an unknown outcome. A managed graph mutation retained its journal identifier after dispatch. Reconciliation did not dispatch a second write.

In a single local benchmark, the median time per audited bearer verification and permission check was 356 microseconds on the previous Promise build, 457 on the migrated Promise interface and 528 through native Effect. These were five warmed batches of 200 pairs on Node 24.13.1, macOS arm64, comparing `290b52e` with `93e026c`. The provider and storage ports were simulated. Use the live tests below for correctness. The benchmark does not predict production response times.

## Reproduce the provider proof

Run `pnpm run test:issuer` and `pnpm run test:bindings` from the repository root. The [test protocol](https://github.com/techsavvyash/heimdall/blob/f23bd237d12b2c2b157497c14b5fca3a999cd754/tests/bindings/protocol.md) defines the trusted inputs. The lab uses PostgreSQL 17.11, ZITADEL 4.19.4, two client registrations sharing a project audience, separate machine subjects and multiple keys on one of those subjects. Each ordered pair runs in separate processes, including same-language pairs.

| Writer → reader | Local | Private Railway job |
| --- | --- | --- |
| TypeScript → TypeScript | 19/19 | 19/19 |
| TypeScript → Go | 19/19 | 19/19 |
| Go → TypeScript | 19/19 | 19/19 |
| Go → Go | 19/19 | 19/19 |

Each cell counts checked observations in one process pair. These checks support I5, I6, A4 and A7 in the [[review/delivery/scenarios|acceptance matrix]]. The matrix also requires complete public journeys per profile.

The private job `8a8d1f70-3b07-4547-aea3-4c2a163560f4` bootstrapped the services, repeated the issuer trials, completed the four process pairs and stopped. The SQL SHA-256 was `76fa6c7e94c1969b614e308cab42c7d2c0e82e8983472a3a57f4af016fa04789`. No existing customer credentials or production identity state entered the job.

| Control | Observed result |
| --- | --- |
| Incorrect proof | Rejected a delayed code exchange on a different login, wrong client or audience, a raw bearer and a second valid signing key sharing a machine subject |
| Scoped cutoff | A command replay preserved a new login. Revoking a family, client, human, product, credential, execution or agent preserved the tested siblings |
| Pending execution | Cancellation before issuance rejected the outstanding response. The same execution ID could not start again |
| Concurrent rotation | The driver observed rotation holding the deployment lock with an old-key issuance queued behind it. Rotation committed first and the old issuance failed |
| Dependency fault | A simulated receipt failure rolled back revocation and rotation. Removing the SQL entry point made checks unavailable. Forced lock waits ended on the server before the client deadline |
| Session authority | Provider tokens alone could not create another family. A verified machine assertion supplies the key ID and flow. A machine access token does not identify the signing key |

The initial candidate had two reproducible failures. A client timeout could leave a blocked PostgreSQL statement. Cancellation before issuance could miss a pending execution. The final proof uses bounded server transactions and a terminal cutoff for each cancelled execution. Only disposable databases used the earlier draft of the binding schema.

## Workspace and application checks

The [branch run](https://github.com/techsavvyash/heimdall/actions/runs/48973067203) and [PR run](https://github.com/techsavvyash/heimdall/actions/runs/48973070429) passed the workspace, functional, service-fault and both PostgreSQL jobs. `pnpm run check` passed 1,989 TypeScript tests with 156 conditional skips, the uncached Go race suite, declarations, tarball installations and 313 rendered Mermaid checks. The package test compiles the Quartz example against the installed SDK. A separate [[evidence/v06-contract-migration|migration rehearsal]] checked the tagged v0.5.0 CLI and both new readers on PostgreSQL 17 and 18.

A negative control used a temporary archive of the tested commit. It changed the expected stale revision error from `conflict` to `unavailable` and the wrong audience error from `unauthenticated` to `forbidden`. Both the TypeScript and Go tests failed on those exact two cases. The shared inputs in the branch remain unchanged.

In run `heimdall-records-a2624136bb5548a18d19ac1f193e688f`, a separate process loaded Ledger’s encrypted Promise session through the native Effect entry point. The service verified the actor and role, required access in Acme, rejected Globex and refused the same session after logout.

In local Chromium, both reference products returned 403 before grant, 204 after grant and 403 immediately after removal. The denied request left the product data unchanged. The same browser read the unaffected workspace with 200. The Support product refused the Ledger token with 401.

| Verification service | Deployment | Checks |
| --- | --- | --- |
| [Ledger](https://reference-ledger-verification.up.railway.app/healthz) | `08bd3474-806f-4de6-9ebf-68d59bca0f16` | Current deployment ID, healthy, anonymous request denied, S256 login redirect |
| [Support](https://reference-support-verification.up.railway.app/healthz) | `0e191690-1334-4883-91a9-0955a439c72f` | Same checks with a distinct application client and callback |

The public verification routes cover startup and unauthenticated behavior. Full sign-in and authorization journeys ran locally and in CI. The private Railway job exercised the binding store with verified provider evidence. The test adapter supplies the authorized manager and a trusted client context. Product policy, workload isolation, encrypted session lifecycle, enterprise retests and every release scenario retain their own gates.
