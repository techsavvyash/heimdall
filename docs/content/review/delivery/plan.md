---
title: Review gates and delivery phases
---

[[review/index|Design review]] · **Current state** Implementation authorized on December 12, 2026. Follow [the issue tracker](https://github.com/techsavvyash/heimdall/issues/70). Validation and engineering setup precede SDK implementation. These are internal phases for one v0.6.0 release.

## Before implementation

| Gate | Discussion and setup required | Exit evidence |
| --- | --- | --- |
| Design review | [D1–D6 recorded](review/scope) including the required negative tests | Agreed scope, remaining provider proof obligations and explicit exclusions |
| 1. Validation | Review the [validation strategy](review/delivery/validation) and local baseline. Set up scenario tracking and reproducible provider tests | A reproducible baseline and a demonstrated failure that the workflow catches |
| 2. Engineering quality | Decide lint and dependency rules, package boundaries, hooks, CI feedback, sub-agent responsibilities, review independence and ownership. Then configure the agreed rules | Demonstrate the checks on representative violations and document how findings are resolved |
| Worktree integration | Use isolated issue branches within the current phase. Review changes before merging into the integration branch | Rerun the combined suite and record applicable evidence. Publication requires separate approval |

The two setup reviews remain separate from the six architecture decisions. They cover how the team will prove and enforce the design. The validation proposal includes a local baseline. Automated coverage enforcement and engineering setup are pending.

### Validation setup brief

ZITADEL is selected. Start with the [[review/contracts/provider-trial|local provider results]] and prove that revoked sessions stay revoked after refresh and that removing one agent credential leaves its sibling usable.

Map each [[review/delivery/scenarios|scenario ID]] to a shared fixture or live probe. Use deterministic clocks and controlled failure points for boundary and recovery cases. Use disposable PostgreSQL, pinned OpenFGA and issuer environments for stateful behavior. Include a TS writer with a Go reader and the reverse. Demonstrate a failing negative test before accepting the harness. Record baseline latency and dependency call counts before setting performance thresholds. A fake cannot certify provider behavior.

### Engineering quality setup brief

Inventory the current hooks and CI gates before proposing changes. Preserve formatting, lint, type checks, Knip, Go vet and race tests, package installation and Quartz verification. Review import boundaries, public API diffs, sensitive logging checks and ownership of shared schemas. Assign implementation work by issue to agents in separate worktrees. Keep contract changes coordinated. The integrator reviews and retests each contribution and owns deployment.

## Implementation sequence

| Phase | Deliverable | Exit evidence |
| --- | --- | --- |
| 1 | Capability proofs, shared schemas and the TypeScript Effect migration | Resolve provider blockers, identity binding, portability and migration strategy. Pause for a provider decision if a required flow cannot be proven |
| 2 | Identity and lifecycle | Custom screens, enrollment, strict SSO, SCIM, session policy, directory and revocation. Prove I1–I8 and P5 |
| 3 | Agent authority | Machine authentication, client attribution, independent execution, delegation, instruction and restricted tasks. Prove A1–A7 |
| 4 | Policy and resource access | Builders, typed facts, role controls, graph writes, snapshots and guarded outbound actions. Prove P1–P4 and P6–P10 |
| 5 | Operational qualification | Complete recovery and SIEM failure drills, test utilities, Compose, Helm and integration guides. Prove O1–O2 and O4–O5 |
| 6 | Release qualification | Rehearse migration and rollback, verify installed TS and Go consumers and npm access, then publish paired artifacts and changelog only after approval. Prove O3 and rerun the entire matrix |

Every phase carries both SDKs, scoped audit, security checks and regression tests. Apply the existing [[implementation-phases|sequential delivery rules]] to each phase. Capture the tested commit, full checks, CI and applicable Railway runtime verification before advancing. A docs deployment cannot substantiate a runtime guarantee. Kubernetes and local checks require their own evidence too.

One release means no intermediate public versions. Archive evidence separately from design decisions and link it by scenario ID. Never include credentials or customer data.

[[review/delivery/scenarios|Acceptance matrix]] · [[review/scope|Decision record]]
