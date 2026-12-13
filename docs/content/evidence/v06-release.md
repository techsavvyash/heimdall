---
title: Phase 6 · Paired SDK release and verification
date: 2026-12-13
---

[[review/delivery/plan|Delivery plan]] · [[guides/operations/upgrade|Migration and recovery]] · [[guides/operations/releases|Changes in v0.6.0]]

**[Heimdall SDKs v0.6.0](https://github.com/techsavvyash/heimdall/releases/tag/sdk/go/v0.6.0)** pairs the TypeScript tarball with the Go module. The [qualification run](https://github.com/techsavvyash/heimdall/actions/runs/49034126951) passed on [4221f8a](https://github.com/techsavvyash/heimdall/commit/4221f8aa502ac80dd53bfaaf80d75afdd6d2888a). [PR 92](https://github.com/techsavvyash/heimdall/pull/92) merged that revision and the subsequent documentation updates. The annotated tag `sdk/go/v0.6.0` points to the tested SDK revision.

## Distribution and installation

| Channel | Verification |
| --- | --- |
| GitHub | The [read-only tag check](https://github.com/techsavvyash/heimdall/actions/runs/49069304835) uses the qualified commit. All three archives and `SHA256SUMS` match the retained files byte for byte. |
| TypeScript | The downloaded `techsavvyash-heimdall-sdk-0.6.0.tgz` passed independent Promise and Effect installs, declaration checks, principal provenance and audited enforcement. See the [tarball installation](guides/v06-migration#typescript). |
| Go | A clean module downloaded `github.com/techsavvyash/heimdall/sdk/go@v0.6.0` from the public module proxy with checksum verification. Its canonical sum was `h1:hI2D62+/B/61JQvdoMZNtUvM4XkEcOk0o8WqEO+tyos=`. Both `heimdall-migrate --version` and `heimdall-keys --version` returned `0.6.0`. |
| npm registry | The [public package](https://www.npmjs.com/package/@techsavvyash/heimdall-sdk/v/0.6.0) and the GitHub tarball matched byte for byte. Both the explicit version and `latest` installed as `0.6.0` at publication. See [installation results](https://github.com/techsavvyash/heimdall/issues/91). |

On December 13, 2026, two clean projects used Node 24.13.1 and npm 11.8.0 with separate empty caches and no registry credentials. One installed `@techsavvyash/heimdall-sdk@0.6.0` and the other installed `@techsavvyash/heimdall-sdk`. Each installation and its `npm ci` replay loaded all six entry points. The setup CLI reported `0.6.0` in all four runs.

Both lockfiles recorded the approved archive's SHA-512 integrity value. The public download was 1,010,372 bytes with SHA-256 `bbb92e0144f3278b2240531b10ad98f4dc338dddefeddc1a8dfcec810eb33937`. The paired verifier checked the npm download, all four GitHub assets and the public Go module against the qualified release.

To repeat the public checks from the tagged checkout, set `input` to the retained qualification directory. The example uses a fresh download directory, Node 24.13.1, pnpm 12.10.1 and Go 1.26.11.

```sh
artifacts=$(mktemp -d)
gh release download sdk/go/v0.6.0 --dir "$artifacts"
cmp "$input/SHA256SUMS" "$artifacts/SHA256SUMS"
(cd "$artifacts" && shasum -a 256 -c SHA256SUMS)
pnpm run check:package "$artifacts/techsavvyash-heimdall-sdk-0.6.0.tgz"
GOWORK=off GOPROXY=https://proxy.golang.org GOSUMDB=sum.golang.org sh scripts/check-go-consumer.sh v0.6.0
node tests/release/public.mjs "$input"
```

## What passed

A clean [branch run](https://github.com/techsavvyash/heimdall/actions/runs/49034126964) and [pull request run](https://github.com/techsavvyash/heimdall/actions/runs/49034130633) each passed 11 jobs. The separate candidate workflow passed 13 jobs. Its plan expanded the [reviewed inventory](https://github.com/techsavvyash/heimdall/blob/4221f8aa502ac80dd53bfaaf80d75afdd6d2888a/contracts/requirements/v0.6.json) into 948 required results across 30 scenarios. Every expected ID appeared exactly once. The comparison rejects missing, duplicate, stale, failed or unrecognized results. Each SDK ran 84 single-process checks. TypeScript → TypeScript, TypeScript → Go, Go → TypeScript and Go → Go each ran 195 checks across independent processes. See the [[review/delivery/scenarios|counts by acceptance scenario]].

| Runner | Passed | What the count includes |
| --- | ---: | --- |
| Identity and sessions | 234 | Enrollment, runtime timeouts, credential cutoffs, workspace removal and the membership directory |
| Browser | 124 | Product-designed screens, redirects, callback rejection, native and CLI handoff, disabled methods |
| Enterprise | 120 | Two customer directories, SAML and OIDC, workspace switching and SCIM lifecycle |
| Authority | 194 | 168 live human, service and agent observations and 26 contract results |
| Policy | 202 | 140 live checks and 62 contract cases for roles, resources, typed policy and batch behavior |
| Operations | 40 | Audited decisions, sink failure and replay, membership and ownership recovery |
| Installed testing helpers | 8 | Isolated execution, unsupported paths and comparison with live adapters |
| Upgrade and rollback | 18 | Installed packages, reader compatibility and restoration under enforced revocation |
| Compose and Helm | 8 | Four independently verified observations per deployment |
| **Total** | **948** | One candidate and one attempt |

Of the 948 results, 830 came from live services, 94 from offline contract tests, 20 from installed consumers and four from tests with networking disabled.

**Scope limits**

- ZITADEL was the sole product issuer. The enterprise fixture supplied two customer directories. The SPIFFE checks used verified workload peers.
- The suite required attempts to use disabled methods, including SMS, to fail. Phone-only login remains deferred.
- Chromium and separate loopback callbacks exercised the device protocol. Products still need to test their app links and secure storage on the target devices.

## What would fail qualification

The final archives, checksums, candidate manifest and plan matched the original inputs byte for byte. In a separate local check, the comparison rejected 20 deliberately altered copies of the reports in memory. The checks included replacing a missing record with a duplicate, copying a result or link from the earlier attempt, relabeling a live result as a fixture, reversing a process pair, omitting an audit receipt and miscounting requests. The original files still passed. The repository’s [regression suite](https://github.com/techsavvyash/heimdall/tree/4221f8aa502ac80dd53bfaaf80d75afdd6d2888a/tests/release) runs during `pnpm run check:acceptance`.

## Exact inputs

The [candidate workflow](https://github.com/techsavvyash/heimdall/blob/4221f8aa502ac80dd53bfaaf80d75afdd6d2888a/.github/workflows/qualification.yml) builds the files once. Each job checks the build, model, schema and archive bytes before and after the run. The final job verifies the combined report against the plan. Download [the qualified bundle](https://github.com/techsavvyash/heimdall/actions/runs/49034126951/artifacts/16643011763) while the GitHub artifact is retained. GitHub may require sign-in.

| File | SHA-256 |
| --- | --- |
| `techsavvyash-heimdall-sdk-0.6.0.tgz` | `bbb92e0144f3278b2240531b10ad98f4dc338dddefeddc1a8dfcec810eb33937` |
| `heimdall-go-v0.6.0.zip` | `05b1bd397cb49301992f4d7e030c1a494fcc33bc52c0b76ea9c3940bdf0e05e5` |
| `heimdall-cli-v0.6.0-linux-amd64.tar.gz` | `53ba37de4b451ebd0a9057e7b204f68440f56e95d0f28a972f3568c8b50d9344` |

- Commit `4221f8aa502ac80dd53bfaaf80d75afdd6d2888a`
- Attempt `gha-49034126951-1`
- Candidate digest `sha256:9931993f991e6049b12dd4e82010df5cb5002d20a5201762f7313ecd166bd526`
- Complete GitHub artifact ZIP `sha256:cfac6fe2497731ed29c2d781b1c0bdbb48759384684e9ca30e7e0742a84cd6e8`
- Compiled model inputs `models-854cbae9e7a2614980cf3a77c50cfe92703c96aff0a2062e527630d46a4ac7ab`
- Persistence tree `sql-3900fbfe60a80e69634f09362aac919973d2f856`

The pinned stateful services were PostgreSQL 17.11, OpenFGA 1.22.0 and ZITADEL 4.19.4. The deployment jobs observed Compose 2.38.2 and Helm 3.22.1 on Kubernetes 1.35.8. The [service manifest](https://github.com/techsavvyash/heimdall/blob/4221f8aa502ac80dd53bfaaf80d75afdd6d2888a/deploy/verification/versions.json) records the container digests. The local macOS build reproduced the same TypeScript and Go SDK archive hashes. A separate external consumer installed the CI archives and compiled the migration examples using Node 24.13.1 and the minimum Go 1.24.0 toolchain. The main run used Go 1.26.11. The operator bundle above targets Linux x86-64. Native operator files are platform-specific.

## Upgrade and recovery

```mermaid
sequenceDiagram
    participant Old as v0.5.0 pair
    participant Store as PostgreSQL
    participant New as v0.6.0 pair
    participant Restore as Restored database
    Old->>Store: Create workspace and record access
    New->>Store: Request admission before activation
    Store-->>New: Refuse incompatible reader
    Old->>Store: Drain both processes and retire login
    New->>Store: Activate protocols and verify membership
    Old->>Store: Attempt old reader on new schema
    Store-->>Old: Refuse startup and verification
    New->>Store: Revoke one session and keep its sibling
    Store->>Restore: Quiesce writers and restore current snapshot
    New->>Restore: Check revoked family and refresh
    Restore-->>New: Refused
    New->>Restore: Check sibling and stored audit history
    Restore-->>New: Allowed with matching evidence
```

The previous clients came from the checksummed v0.5.0 GitHub tarball and the pinned Go tag. The new consumers installed the exact candidate through a read-only loopback npm registry and an empty Go module cache. The TypeScript Promise and Effect consumers, the external Go application and the migration examples compiled. The operational commands reported the paired version. Both versioned `go install` examples for `heimdall-keys` and `heimdall-migrate` also worked against the local module proxy on Go 1.24.0. The Go module checksum was `h1:hI2D62+/B/61JQvdoMZNtUvM4XkEcOk0o8WqEO+tyos=`.

The rehearsal changed processes one at a time and denied new admission while incompatible. Both old readers were drained before activation. One session was revoked and a different session remained usable. After a PostgreSQL dump and restoration to a separate database, fresh compatible workers still refused the revoked session, refresh, old readers and unbound credentials. Membership generation, audit event digests and delivery records survived. ZITADEL and OpenFGA stayed in place throughout this database exercise. Restoring an identity service or graph from an older snapshot requires separate reconciliation.

## Request cost

All 42 series passed with 546 timed iterations and 3,588 authenticated requests. The test used four members, 40 distinct actions, a batch limit of seven and a maximum delegation depth of three. It ran one workload at a time. The real issuer, graph, revocation checks, audit writes and delivery queue remained enabled. The benchmark database received a larger audit budget at initialization.

Each cell gives warm p50 / p95 / p99 latency in milliseconds for the whole workload. The 40 separate requests each authenticate and check one permission. The 40-action snapshot authenticates once and splits into six OpenFGA batch calls. The directory workload visits every page. These measurements describe the Actions runner. No latency threshold was imposed.

| Workload | TypeScript Promise | TypeScript Effect | Go |
| --- | ---: | ---: | ---: |
| One permission | 134.9 / 142.3 / 142.5 | 137.8 / 145.0 / 153.9 | 133.1 / 136.0 / 144.1 |
| 40 separate requests | 4742.6 / 4853.7 / 4907.1 | 4883.8 / 4969.2 / 4992.4 | 5031.2 / 5085.0 / 5091.1 |
| 7 actions in one request | 204.7 / 229.1 / 229.3 | 199.2 / 211.1 / 216.6 | 202.1 / 209.0 / 212.0 |
| 8 actions in one request | 209.8 / 222.7 / 228.5 | 206.8 / 217.7 / 219.1 | 209.9 / 215.9 / 221.0 |
| 40 actions in one request | 380.5 / 391.1 / 393.7 | 383.4 / 399.8 / 411.5 | 393.1 / 408.6 / 453.2 |
| Directory, two per page | 418.0 / 441.9 / 443.9 | 422.4 / 458.7 / 463.8 | 418.4 / 428.8 / 432.6 |
| Three delegation steps | 755.1 / 788.0 / 790.9 | 759.5 / 777.6 / 783.0 | 745.1 / 779.1 / 799.3 |

Each series measured six cold iterations or 20 warm iterations after three warmups. Cold includes the first workload after initialization. The report includes worker communication and excludes process startup. The short sample makes warm p99 the observed maximum. See `performance.json` in the bundle for cold percentiles, throughput, OpenFGA requests, committed audit counts and delivery rows. The runner does not count every SQL statement or issuer HTTP call.

For a screen that needs 40 answers at once, prefer a single permission snapshot. It keeps one authenticated request and an audit outcome for each action. Recheck the operation on the server when the user actually acts. A previously rendered screen cannot establish current access.

## Runtime verification

The private Railway worker ran this revision in deployment `f50988ce-d3a4-48eb-9b3c-92a98090ed51`. It used disposable state and exited after validating the issuer, cross-language bindings, live SDK calls, policy contracts, audit delivery and cleanup.

| Check | Observed on Railway |
| --- | --- |
| Issuer and sessions | Two clean issuer runs and 19 binding checks per pair |
| Human profiles | 1,646 checked calls across browser, native and CLI, 228 observations |
| Agent and delegation | 2,290 checked calls, 848 decisions, 4,230 durable events and 168 observations |
| Policy | 4,280 checked calls, 3,128 decisions, 236 policy writes, 7,936 durable events and 62 additional contract cases |
| Audit and delivery | 1,469 checked calls, 1,281 decisions, 3,791 distinct events acknowledged and 332 duplicate deliveries with stable content |

Both reference deployments returned 401 for anonymous access, redirected sign-in with 303 and used S256 PKCE. Ledger ran under `695f523f-e601-4eab-b78c-8035969c96e2` and Support under `7b677f42-c653-487a-8e39-80a4015d8989`. These checks establish entry-point behavior. The live scenario suites supply the detailed access and isolation evidence.

## Concurrent sign-in follow-up

Two local attempts during [[evidence/v06-identity|Phase 2]] had refused sign-in after a directory reactivation under concurrent load. The root cause remains unconfirmed. On this revision, two fresh trials ran the identity suite and the customer-directory suite at the same time. Each trial used separate disposable databases, fresh keys and unmodified deadlines.

Each trial verified 1,646 public identity calls, 228 identity observations and 120 enterprise observations, including SAML and OIDC reactivation in all four SDK pairings. All outcomes and recorded side effects matched the plan across both trials. The earlier refusal did not recur. These additional runs contributed no rows to the 948-result report.

To repeat a trial, use the [verified upstream directory fixture](https://github.com/techsavvyash/heimdall/blob/4221f8aa502ac80dd53bfaaf80d75afdd6d2888a/tests/identity/enterprise/README.md) with `HEIMDALL_TEST_KEYCLOAK_HOME` set for the customer directory. Run both commands concurrently from the built checkout, using an empty output directory on each trial.

```sh
trial=$(mktemp -d)
HEIMDALL_HUMAN_EVIDENCE="$trial/identity.json" node tests/identity/probe.mjs &
identity=$!
HEIMDALL_ENTERPRISE_EVIDENCE="$trial/enterprise.json" node tests/identity/enterprise/managed.mjs &
directory=$!
result=0
wait "$identity" || result=1
wait "$directory" || result=1
test "$result" = 0
```

## Reproduce the checks

Use the [release rehearsal instructions](https://github.com/techsavvyash/heimdall/blob/4221f8aa502ac80dd53bfaaf80d75afdd6d2888a/tests/release/README.md) at the tested commit. From a clean checkout of the exact revision, download the qualified bundle outside the repository. GitHub keeps this workflow artifact for 90 days.

```sh
git rev-parse HEAD
# Expect 4221f8aa502ac80dd53bfaaf80d75afdd6d2888a
input=$(mktemp -d)
gh run download 49034126951 -n qualified-4221f8aa502ac80dd53bfaaf80d75afdd6d2888a-1 -D "$input"
pnpm install --frozen-lockfile
pnpm run check
node tests/release/candidate.mjs verify "$input"
node tests/acceptance/check.mjs qualify "$input/candidate.json" "$input/results.json"
(cd "$input" && shasum -a 256 -c SHA256SUMS)
```

The macOS Docker build cache reported an overlay filesystem error. The Compose and Helm qualification results came from clean Linux CI runners.

The local workspace gate passed 2,663 Vitest tests and skipped 166 optional or service-dependent tests. Skips receive no acceptance credit. The uncached Go race suite, package checks and 328 built Mermaid diagrams passed on this revision.

## Checking the immutable tag

[Workspace checks on the tag](https://github.com/techsavvyash/heimdall/actions/runs/49066681518) passed all 11 jobs. The [original tag workflow](https://github.com/techsavvyash/heimdall/actions/runs/49066681576) then exposed an error in a separate integration test. It treated every fixture except `ledger-resources` as a support ticket. The new `ledger-authority` fixture declares an invoice. The test selected a missing model before checking that fixture.

[PR 94](https://github.com/techsavvyash/heimdall/pull/94) selects the declared resource and adds the probe to ordinary CI. The [first recheck](https://github.com/techsavvyash/heimdall/actions/runs/49068221179) passed all three OpenFGA fixtures and the public Go install. The clean-checkout guard then refused to verify the archives. Importing the integration helpers reproduced this failure locally when Python wrote bytecode into the checkout.

The [next recheck](https://github.com/techsavvyash/heimdall/actions/runs/49069304835) disables Python bytecode writes and keeps the clean-checkout guard. Both checks pin the existing tag to `4221f8a`. The corrected probe runs only for the OpenFGA step. The original test is restored before verifying the qualified files. Local negative checks rejected a wrong tag, mismatched commit and changes to the SDKs, the fixture or other tests.

## Findings during qualification

The rehearsals exposed four problems. The fixes are included in this commit.

- Selecting a session from an unfiltered issuer page failed once the test created more identities. Each pair now signs in a dedicated subject and resolves exactly that subject's password-verified session before revoking it.
- An external Go installation rejected the policy worker's private SDK imports. A separate model compiler now seeds the disposable graph. The external consumer compiles and runs with public imports only.
- The original performance workload exhausted the disposable audit quota. The benchmark now sets enough capacity during initialization. The ordinary deployment defaults and admission checks are unchanged.
- An [earlier revision](https://github.com/techsavvyash/heimdall/actions/runs/49032356915) passed in CI. Its benchmark reused a short-lived authenticated principal across 40 serial calls. Under local contention the later checks failed closed. The corrected benchmark authenticates each independent request and keeps the existing freshness limit. The batch comparison authenticates once and records each individual decision.
