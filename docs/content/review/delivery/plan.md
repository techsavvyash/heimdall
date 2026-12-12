---
title: Review gates and delivery phases
---

[[review/index|Design review]] · **Current state** Implementation authorized on December 12, 2026. Follow [the issue tracker](https://github.com/techsavvyash/heimdall/issues/70). The [[evidence/v06-setup|validation and engineering setup]] passed. [[evidence/v06-foundation|Phase 1]] validated the Effect migration, shared records and revocation proof. [[evidence/v06-identity|Phase 2]] verified human identity, session policy, directory access and enterprise lifecycle. [[evidence/v06-authority|Phase 3]] verified machine credentials, restricted execution, delegation and instructions. [[evidence/v06-policy|Phase 4]] verified permission snapshots, policies, resource grants, workspace roles and outbound operations. [[evidence/v06-operations|Phase 5]] verified audit delivery, recovery, local test helpers and both developer deployments. Phase 6 covers the release rehearsal and complete candidate matrix. These are internal phases for one v0.6.0 release.

## Before implementation

| Gate | Discussion and setup required | Exit evidence |
| --- | --- | --- |
| Design review | [D1–D6 recorded](review/scope) including the required negative tests | Agreed scope, remaining provider proof obligations and explicit exclusions |
| 1. Validation | Review the [validation strategy](review/delivery/validation) and local baseline. Set up scenario tracking and reproducible provider tests | A reproducible baseline and a demonstrated failure that the workflow catches |
| 2. Engineering quality | Decide lint and dependency rules, package boundaries, hooks, CI feedback, sub-agent responsibilities, review independence and ownership. Then configure the agreed rules | Demonstrate the checks on representative violations and document how findings are resolved |
| Worktree integration | Use isolated issue branches within the current phase. Review changes before merging into the integration branch | Rerun the combined suite and record applicable evidence. Publication requires separate approval |

The [[evidence/v06-setup|setup evidence]] records the provider trials, a failing browser assertion, both reference products and the import rules. Each issue uses its own worktree. The integrator reviews the diff, merges only within the current phase and runs the combined checks. Separate the deployed revision, the test scope and the result in each evidence record.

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
