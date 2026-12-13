---
title: How we test the integration
---

[[review/delivery/scenarios|30 acceptance scenarios]] · [[review/scope|D1–D6]] · **Validation strategy for v0.6.0**. The [[evidence/v06-release|candidate results]] cover the integrated build. Earlier measurements remain below for comparison.

## Start with a user journey

The first test should answer a question a customer can verify. **If I remove someone while they have an editor open, can they still save?** Run through the product API, check the database independently and follow the audit event to a receiving system. A correct HTTP response alone cannot prove the absence of a write.

Use the two existing reference products. Ledger plays the Editor role in the scenario, with an invoice action in place of document editing. Support is independent. Give each North and South, reuse local IDs deliberately, and use distinguishable synthetic records. Start each run with isolated projects, stores, schemas and inboxes. Use a separate environment for the isolation control. Keep credentials out of evidence and destroy test data after capture.

```mermaid
sequenceDiagram
  participant User as Mira
  participant TS as Ledger TS
  participant Go as Ledger Go
  participant Admin as North admin
  participant DB as Product database
  participant Sink as Audit receiver
  User->>TS: Sign in and list allowed actions
  TS-->>User: Can edit North
  User->>Go: Save North invoice
  Go->>DB: Commit authorized change
  Admin->>TS: Remove North membership
  TS-->>Admin: Confirm durable removal
  User->>Go: Retry edit with old session and fresh request ID
  Go-->>User: Forbidden
  User->>Go: Read South invoice
  Go-->>User: South record only
  Go-->>Sink: Export decision receipts
  Note over DB,Sink: Compare row versions and receipts independently
```

1. Run separate processes against the same product state. Prove the first save changes exactly one expected row. Keep the old screen and session open.
2. Wait for the confirmed removal response. Submit a new operation immediately through the other replica. Use a distinct operation ID so duplicate suppression cannot hide an authorization bug. Assert a denial receipt and unchanged row, version, job queue and connector call count.
3. Prove South still works. Support must reject the Ledger token. An authenticated Support user without membership must still be denied. Grant access in Support and verify a successful independent read.
4. Reset state and repeat with session, subject, client and individual agent credential revocation. Expect identity refusal for revoked authentication and a policy denial for lost membership with valid identity. Try refresh where supported. Verify the surviving sibling for each scope and a genuinely new login.
5. Run TS → Go, Go → TS, TS → TS and Go → Go for shared-state changes, including recovery after process restart. Each pair uses distinct processes. For pure policy cases, compare both SDKs with the same independently written expected outcomes.

Record the commit acknowledgement and the start of the next request in the test driver. Never sleep to obtain a passing revocation test. Use separate cases for requests already in flight. A previous allow cannot guarantee cancellation of a transaction already dispatched.

## Where each test runs

| When | Environment and action | What a failure blocks |
| --- | --- | --- |
| While editing | Shared fixtures, injected clocks, network-disabled test helpers and focused SDK tests | Local confidence in the changed behavior |
| Every PR | Existing workspace checks, real disposable PostgreSQL and pinned OpenFGA, two-process tests, fault probes and clean package consumers | Merge of a regression or an uncovered changed guarantee |
| Protected integration run | Pinned ZITADEL API and Login, real provider sessions, separate SAML and OIDC directories, SCIM client, SMS delivery only if enabled, instrumented SIEM receiver and product backends | Qualification of the affected profile. Run on relevant trusted changes, nightly and at each applicable phase gate |
| Phase exit | Deploy the tested commit to isolated Railway verification, rerun applicable journeys from outside the deployment, record deployed versions and matching evidence | Advancing to the next phase |
| Release candidate | Run every required case on the same candidate. Include clean Compose, disposable Kubernetes with Helm, upgrade and rollback, installed SDKs and CLI | The single paired release |

Keep provider credentials out of untrusted PRs. Use the real issuer for code issuance and verification. A controlled message sink may capture the code in memory. Include a delivery check with a permitted test number before claiming live SMS delivery. Use a browser for web login and an emulator or device for the native redirect and secure storage path. Never collect codes, raw cookies, keys, tokens or unredacted traces in CI artifacts.

## Coverage map

The [[review/delivery/scenarios|scenario definitions]] specify outcomes. The links below lead to the probes at the tested commit. The [collector](https://github.com/techsavvyash/heimdall/blob/4221f8aa502ac80dd53bfaaf80d75afdd6d2888a/tests/release/collect.mjs) runs each group against the same input and compares the complete result set with a plan created before execution.

| Cases | Representative probes | Required observations |
| --- | --- | --- |
| I1, I7, I8 · D1 | [browser/probe.mjs](https://github.com/techsavvyash/heimdall/blob/4221f8aa502ac80dd53bfaaf80d75afdd6d2888a/tests/identity/browser/probe.mjs), [managed.mjs](https://github.com/techsavvyash/heimdall/blob/4221f8aa502ac80dd53bfaaf80d75afdd6d2888a/tests/identity/enterprise/managed.mjs) | Custom screens for each enabled method, disabled-method refusal during enrollment and recovery, real native callback, CLI, cancellation, replay and family continuity |
| I2, I3 · D1 | [admissions.mjs](https://github.com/techsavvyash/heimdall/blob/4221f8aa502ac80dd53bfaaf80d75afdd6d2888a/tests/identity/admissions.mjs), [managed.mjs](https://github.com/techsavvyash/heimdall/blob/4221f8aa502ac80dd53bfaaf80d75afdd6d2888a/tests/identity/enterprise/managed.mjs) | All four enrollment modes, product invitation binding, both SSO protocols, SCIM create, update, disable, remove and stale replay. Verify independent tenant survives |
| I4, I5, I6 · D3 | [sessions/probe.mjs](https://github.com/techsavvyash/heimdall/blob/4221f8aa502ac80dd53bfaaf80d75afdd6d2888a/tests/sessions/probe.mjs), [cutoff-evidence.mjs](https://github.com/techsavvyash/heimdall/blob/4221f8aa502ac80dd53bfaaf80d75afdd6d2888a/tests/identity/cutoff-evidence.mjs), [authority-cutoffs.mjs](https://github.com/techsavvyash/heimdall/blob/4221f8aa502ac80dd53bfaaf80d75afdd6d2888a/tests/identity/authority-cutoffs.mjs), [managed.mjs](https://github.com/techsavvyash/heimdall/blob/4221f8aa502ac80dd53bfaaf80d75afdd6d2888a/tests/identity/enterprise/managed.mjs) | Change bounds at runtime. Check idle and absolute deadlines, rotation races, cross-replica refusal and storage outages for every enabled profile |
| A1, A2, A5, A6 · D2 | [authority-delegations.mjs](https://github.com/techsavvyash/heimdall/blob/4221f8aa502ac80dd53bfaaf80d75afdd6d2888a/tests/identity/authority-delegations.mjs), [authority-contract.mjs](https://github.com/techsavvyash/heimdall/blob/4221f8aa502ac80dd53bfaaf80d75afdd6d2888a/tests/identity/authority-contract.mjs) | Four human and agent directions, explicit limits, child narrowing, isolated concurrent tasks, queued execution and ancestor revocation |
| A3, A4, A7 · D1–D3 | [authority-credentials.mjs](https://github.com/techsavvyash/heimdall/blob/4221f8aa502ac80dd53bfaaf80d75afdd6d2888a/tests/identity/authority-credentials.mjs), [authority-cutoffs.mjs](https://github.com/techsavvyash/heimdall/blob/4221f8aa502ac80dd53bfaaf80d75afdd6d2888a/tests/identity/authority-cutoffs.mjs) | Separate initiator and executor permissions, client ceilings, two keys per agent, credential lineage and disablement. Test SPIFFE rotation and wrong trust domain when enabled. Refuse unproven profiles |
| P1, P2, P7 · D4 | [policy-snapshots.mjs](https://github.com/techsavvyash/heimdall/blob/4221f8aa502ac80dd53bfaaf80d75afdd6d2888a/tests/identity/policy-snapshots.mjs), [policy-contract.mjs](https://github.com/techsavvyash/heimdall/blob/4221f8aa502ac80dd53bfaaf80d75afdd6d2888a/tests/identity/policy-contract.mjs), [policy-batch-contract.mjs](https://github.com/techsavvyash/heimdall/blob/4221f8aa502ac80dd53bfaaf80d75afdd6d2888a/tests/identity/policy-batch-contract.mjs) | Compare individual and batch answers on stable data. Exercise malformed results, typed boundaries, direct and resolved attributes, missing facts and subject selection in all four authoring formats |
| P3, P5 · D4 | [policy-role-profiles.mjs](https://github.com/techsavvyash/heimdall/blob/4221f8aa502ac80dd53bfaaf80d75afdd6d2888a/tests/identity/policy-role-profiles.mjs), [identity/probe.mjs](https://github.com/techsavvyash/heimdall/blob/4221f8aa502ac80dd53bfaaf80d75afdd6d2888a/tests/identity/probe.mjs) | Race revisions in all four role modes. Page humans and agents with enrichment on and off, tampered cursors, reader removal and dependency failure |
| P4, P8 · D5 | [policy-roles.mjs](https://github.com/techsavvyash/heimdall/blob/4221f8aa502ac80dd53bfaaf80d75afdd6d2888a/tests/identity/policy-roles.mjs), [policy-resources.mjs](https://github.com/techsavvyash/heimdall/blob/4221f8aa502ac80dd53bfaaf80d75afdd6d2888a/tests/identity/policy-resources.mjs) | Lost responses, delayed writers, failed reconciliation, resource reuse and rejoin. Exercise every gated interface |
| P6, P9 · D4 | [policy-resource-profiles.mjs](https://github.com/techsavvyash/heimdall/blob/4221f8aa502ac80dd53bfaaf80d75afdd6d2888a/tests/identity/policy-resource-profiles.mjs), [policy-outbound.mjs](https://github.com/techsavvyash/heimdall/blob/4221f8aa502ac80dd53bfaaf80d75afdd6d2888a/tests/identity/policy-outbound.mjs) | Expiry at minus one, exact and plus one millisecond. Change connection, target or facts before dispatch. Confirm zero calls on refusal and no automatic spending on allow |
| P10 · D1, D6 | [policy-products.mjs](https://github.com/techsavvyash/heimdall/blob/4221f8aa502ac80dd53bfaaf80d75afdd6d2888a/tests/identity/policy-products.mjs) | Two products by two workspaces, fixed tenant, cross-environment rejection and positive controls after removal |
| O1 · D5 | [operations-audit.mjs](https://github.com/techsavvyash/heimdall/blob/4221f8aa502ac80dd53bfaaf80d75afdd6d2888a/tests/identity/operations-audit.mjs), [operations-siem.mjs](https://github.com/techsavvyash/heimdall/blob/4221f8aa502ac80dd53bfaaf80d75afdd6d2888a/tests/identity/operations-siem.mjs) | Verify durable audit for allows, denials, each batch item, role changes, transfers and recovery. Interrupt delivery and reconcile stable event IDs after replay |
| O2, O4 · D6 | [stack.sh](https://github.com/techsavvyash/heimdall/blob/4221f8aa502ac80dd53bfaaf80d75afdd6d2888a/tests/adoption/stack.sh), [helpers-offline.mjs](https://github.com/techsavvyash/heimdall/blob/4221f8aa502ac80dd53bfaaf80d75afdd6d2888a/tests/identity/helpers-offline.mjs), [helper-parity.mjs](https://github.com/techsavvyash/heimdall/blob/4221f8aa502ac80dd53bfaaf80d75afdd6d2888a/tests/identity/helper-parity.mjs) | Install and upgrade both deployment options. Compare supported fake behavior against real adapters. Verify unsupported paths fail explicitly |
| O3 · D3, D6 | [consumer.mjs](https://github.com/techsavvyash/heimdall/blob/4221f8aa502ac80dd53bfaaf80d75afdd6d2888a/tests/release/consumer.mjs), [upgrade.mjs](https://github.com/techsavvyash/heimdall/blob/4221f8aa502ac80dd53bfaaf80d75afdd6d2888a/tests/release/upgrade.mjs), [rollback.mjs](https://github.com/techsavvyash/heimdall/blob/4221f8aa502ac80dd53bfaaf80d75afdd6d2888a/tests/release/rollback.mjs) | Upgrade v0.5.0 one process at a time, reject unsafe readers, drain writers, rehearse rollback and reinstall exact artifacts |
| O5 · D5, D6 | [operations-lifecycle.mjs](https://github.com/techsavvyash/heimdall/blob/4221f8aa502ac80dd53bfaaf80d75afdd6d2888a/tests/identity/operations-lifecycle.mjs), [operations-lifecycle-state.mjs](https://github.com/techsavvyash/heimdall/blob/4221f8aa502ac80dd53bfaaf80d75afdd6d2888a/tests/identity/operations-lifecycle-state.mjs) | Restart at each durable step. Check operator scope, idempotent retries, last-owner races, retirement, audit and isolation |

Start with the [[review/contracts/provider-trial|local provider results]] and rerun the [[review/contracts/providers|provider qualification]] cases against the proposed deployment. A mandatory profile that cannot meet its contract stops progress. For optional features, require either positive proof when enabled or a test that unsupported activation fails. Do not count a skipped mandatory profile as optional.

## Make failures reproducible

- **Uncertain graph write.** Pause a real write after dispatch, drop the reply and let a second process inspect state. Even a matching read cannot reopen North. Exercise checks, snapshots, discovery, administration and queued work while South remains usable. Release the late writer, verify quiescence, reconcile authoritative state and persist recovery. Interrupt each step and repeat after restart.
- **Audit versus delivery.** Fail the local commit before returning an allow. Require audit_unavailable and no protected work. Separately disconnect the SIEM receiver, permit locally committed work and replay the outbox. Compare unique IDs and contents, allowing transport retries. If a mutation already went out, require outcome_unknown and a recovery reference.
- **Time and cancellation.** Advance trusted clocks for policy boundaries. Use synchronization points for refresh, removal and dispatch races. Cancel before dispatch and after dispatch separately. Compare the [[review/contracts/sdk|error contract]], durable state and work performed.
- **Performance.** Measure single checks, 40 distinct actions, batch limits and forced splits, directory pages and deepest configured delegation. Record cold and warm p50, p95, p99, dependency counts, errors and throughput at fixed concurrency and data size. Compare identical environments with audit and revocation enabled. Establish budgets from repeatable baseline runs before enforcing latency thresholds. Reject missing results and unintended per-action calls even when fast.

## How we know nothing was missed

The [versioned inventory](https://github.com/techsavvyash/heimdall/blob/4221f8aa502ac80dd53bfaaf80d75afdd6d2888a/contracts/requirements/v0.6.json) links each case to a scenario, SDK, profile, environment, implementation phase and expected result. The [qualification code](https://github.com/techsavvyash/heimdall/blob/4221f8aa502ac80dd53bfaaf80d75afdd6d2888a/tests/acceptance/qualification.mjs) expands the requirements **before** the tests run and compares results against that plan independently of test discovery.

Example for I6 with two supported profiles and four process pairs. Require eight results for the revocation case alone. If seven pass and the eighth is missing, the gate fails. A passing browser case cannot fill a missing native result. Check the refresh, sibling and outage assertions separately within each applicable run.

Every result carries the commit, artifact digest, service versions, model and schema revisions, synthetic scope, operation ID, expected and actual outcome, side effects, redacted receipts and run link. Reject missing, skipped, stale, flaky or inconclusive required evidence. Preserve failed attempts. A rerun needs an explained fix or a documented infrastructure recovery. Any change to an agreed guarantee must update both the inventory and its tests.

Before publication install the checksummed TS archive, test npm installation through an isolated registry and compile an external Go consumer from the candidate module without workspace replacement. After publication repeat against the public npm package, GitHub asset and Go tag. Compare hashes and versions. Record public verification separately from pre-release proof.

## Local baseline · December 12, 2026

At commit 1c37a26 the default TypeScript run passed 1,841 tests and skipped 155. The uncached Go race suite, SDK build and paired Ledger and Support resource checks against OpenFGA passed. The PostgreSQL probe with pinned administration and SDK recovery also passed, including cross-language reads, lost commit responses and audit rollback. Identity status in these local probes uses fixtures. Skips receive no qualification credit.

In a disposable copy of the commit, changing the expected Ledger modelHash in tenant-model-v1.json to an incorrect value failed both the TypeScript tenant-model test and Go TestTenantModel. Both passed after restoration. This demonstrates shared fixture sensitivity. The candidate comparison also rejects removal of any required result.

From a prepared checkout with Docker and no external provider overrides, reproduce the existing local checks in order.

```sh
pnpm install --frozen-lockfile
pnpm test
pnpm run test:go
pnpm run build
sh tests/integration/resource-model-local.sh
HEIMDALL_PROBE_PINNED_ADMIN=1 HEIMDALL_PROBE_SDK_RECOVERY=1 python3 tests/integration/postgres-records.py
```

The [[evidence/v06-setup|automated setup run]] adds an inventory checker, a disposable issuer lab and a real browser journey. Use the linked case and deployment evidence to distinguish covered checks from the full release gate.

[[review/delivery/plan|Next · Review gates and phases]]
