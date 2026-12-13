---
title: Phase 3 · Agents and delegated authority
date: 2026-12-12
---

[[review/delivery/plan|Delivery plan]] · [[guides/agents/index|Integrate an agent]] · [[guides/agents/delegation|Delegate a task]] · [Tested source](https://github.com/techsavvyash/heimdall/commit/2eacfceec23d63d2f82590f4a3deea41bfd98df6)

## One agent, two concurrent tasks

A product gave a single agent permission to read and delete invoices. Its host launched a reading task and a deletion task with distinct sender bindings, handles and approved actions. The product submitted both through different SDK processes. Only the reading task could read. Only the deletion task could delete. Swapping a handle, changing a target or selecting a broader execution mode failed.

```mermaid
sequenceDiagram
    participant H as Trusted product host
    participant A as First SDK process
    participant Z as ZITADEL
    participant B as Second SDK process
    participant P as PostgreSQL and OpenFGA
    H->>A: Start a bound machine challenge
    A-->>H: One use challenge for this assignment
    H->>B: Submit signed machine assertion and workload evidence
    B->>Z: Verify machine, key and issuer grant
    B->>P: Record the bound credential family
    B-->>H: Opaque execution handle
    H->>A: Bind the approved read task
    A->>P: Check current rights and persist task restrictions
    H->>B: Authenticate the read task and attempt delete
    B->>P: Check scope and commit refusal
    B-->>H: Delete denied
    H->>A: Revoke this machine credential
    A->>P: Commit local cutoff before provider cleanup
    H->>B: Use the previous handle to read
    B->>P: Observe the cutoff
    B-->>H: Authentication refused
```

A different credential for the same agent survived the cutoff. Managed membership generations stayed unchanged. ZITADEL subsequently reported the machine account as inactive, refused a fresh assertion and no longer considered the previously issued token active. This installation uses one machine account and one signing key per credential slot. Removing a single key from a shared machine account cannot provide that guarantee.

## Acceptance results

Each public run exercised TypeScript to TypeScript, TypeScript to Go, Go to TypeScript and Go to Go as separate processes. The TypeScript positions exercised the Promise API and Effect. The disposable product provided real roles, isolated execution evidence, approved task limits and a workspace lookup for resources.

| Case | Verified outcome |
| --- | --- |
| A1 · Delegation | Human and agent grantors could each delegate to humans and agents. Independent agent grants required an active issuing task. A cycle, ineligible recipient or wider child scope failed. |
| A2 · Task isolation | The two concurrent tasks had separate approvals. An agent's own delete right could not widen a delegated read. Changing workspace, resource, credential or mode failed. A revised grant required fresh authentication under the narrower scope. |
| A3 · Instructions | The executor used its own rights and the initiator needed a distinct request permission. Missing either right blocked execution. A rejected self-instruction left no receipt. |
| A4 · Credential isolation | Registration granted no business access. A machine with two keys could not activate a slot. Selective revocation preserved sibling credentials. The human refresh API rejected an agent-only client and refused a retired handle presented to a human client. |
| A5 · Time and ancestry | A three-hop chain rejected the fourth grant. Revoking its root invalidated all descendants. Expiry, queued work after initiator removal, and a prior membership after a rejoin were refused. Shared clock fixtures checked the exact deadline. |
| A6 · Product limits | Absent, zero or unsupported limits blocked delegation configuration. With maximum depth one, a direct grant worked and an attempted child wrote no record. |
| A7 · Verified workload | A host verifier checked mutual TLS with a temporary trust root, a rotated key for one SPIFFE ID and a second trust domain. Wrong sender, untrusted issuer, ambiguous identities and absent verifier failed. A client-wide cutoff preserved the other client. Disabling the agent blocked both. |

A restricted human execution was bound to the exact verified session. Refresh retained the binding. A different sign-in for the same person could not inherit it, even after the original was revoked. Isolation of task credentials and live verification of workload assignments remain duties of the product host. The TLS exercise used temporary certificates and did not run a SPIRE control plane.

## Reproduce the run

Run from the repository root with the frozen workspace dependencies, Go and Docker.

```sh
pnpm run check
pnpm run test:authority:storage
pnpm run test:authority
pnpm run test:functional
```

The [storage tests](https://github.com/techsavvyash/heimdall/blob/2eacfceec23d63d2f82590f4a3deea41bfd98df6/tests/identity/authority-storage.mjs) exercised a generation upgrade, refusal of a damaged writer gate, contention, deadline checks and cross-language receipts. TypeScript wrote a grant, Go revoked it, and TypeScript verified the denial. The [public tests](https://github.com/techsavvyash/heimdall/blob/2eacfceec23d63d2f82590f4a3deea41bfd98df6/tests/identity/authority.mjs) used a separate database role and independently inspected audit events and delivery rows.

The [branch checks](https://github.com/techsavvyash/heimdall/actions/runs/49000834067) and [pull request checks](https://github.com/techsavvyash/heimdall/actions/runs/49000838369) passed. The workspace run passed 2290 TypeScript tests with 164 environment-dependent skips. The Go race suite, package installs, type checks and 318 generated Mermaid diagrams passed. Dedicated jobs ran the provider, PostgreSQL, enterprise and browser checks.

Two disposable consumer projects also compiled the examples from the agent and delegation guides. Six TypeScript examples passed strict type checks against the locally packed SDK, including the Effect entry point. Four Go code blocks compiled against the checked-out module. These examples target the prerelease source. The published v0.5.0 artifacts lack the new APIs.

## What changed after the first runs

An earlier concurrent run lost a control grant during a check that expected it to remain usable. The test now asserts that the control is still within its lifetime before checking revocation. A separate short-lived grant tests expiry. Production timeouts are unchanged.

An earlier pull request run stopped while starting a reference backend. The log lacked enough detail to identify the cause. The fixture now starts its long-lived listeners before allocating application ports and reports the affected product and a bounded error category if readiness fails. Five tests cover the diagnostic behavior. In both local runs and both GitHub jobs the products returned 403 before a grant, 204 after it and 403 after removal. The rejected write left the record unchanged and a separate allowed read still returned 200.

## Railway runtime verification

| Deployment | Observations |
| --- | --- |
| Private qualification worker `f7522eae-e950-4260-8eaf-7d2acb03aeb2` | Pinned ZITADEL, PostgreSQL and OpenFGA. The issuer and 19 binding checks per pair passed, followed by 1026 public identity calls and 1678 authority calls. |
| [Ledger](https://reference-ledger-verification.up.railway.app/healthz) `8f3fac31-cb4a-4825-8067-240e057eb11e` | Deployment identity and health matched. The protected route returned 401 anonymously and sign-in returned 303 with S256 PKCE. |
| [Support](https://reference-support-verification.up.railway.app/healthz) `07e81f30-f308-4aed-89f4-e1380d186bd7` | The same checks passed against the second product with its own client registration. |

The local run, both GitHub jobs and the Railway run each verified 556 complete authorization decisions and 2908 durable events. Every inspected event had a corresponding SIEM delivery row. Delivery to a remote sink during failures belongs to Phase 5. The reference product smoke checks cover human entry points. The isolated worker ran the public agent APIs. Full release qualification remains open.
