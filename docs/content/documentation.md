---
title: Heimdall documentation
---

Heimdall adds authentication and workspace authorization to a product backend through TypeScript and Go SDKs. Multiple products can share ZITADEL and OpenFGA while keeping memberships and policies separate.

## Review v0.6.0

**[[review/index|Start the design review →]]** The TypeScript and Go candidate passed [[evidence/v06-release|948 required checks]]. Publication is pending approval. Track [[review/delivery/plan|implementation and verification]] by phase.

| I want to review | Read |
| --- | --- |
| What is required, excluded or awaiting proof | [Decisions and scope](review/scope) |
| How a user or agent gets access | [Identity](review/identity/index) and [authorization](review/authorization/index) |
| What a product developer integrates | [SDK contracts](review/contracts/sdk) and [integration examples](review/delivery/adoption) |
| How access survives failures and migrations | [Graph and storage](review/contracts/state) and [acceptance scenarios](review/delivery/scenarios) |
| How to integrate and test sign-in | [Candidate guide](guides/v06-identity) and [identity evidence](evidence/v06-identity) |
| How to connect an agent and restrict its tasks | [Agent integration](guides/v06-agents), [delegation](guides/v06-delegation) and [test evidence](evidence/v06-authority) |
| How to define and enforce workspace access | [Decisions](guides/v06-decisions), [roles](guides/v06-roles) and [resources](guides/v06-resources) |
| How to authorize the last step before an external call | [Outbound guard](guides/v06-outbound) and [test evidence](evidence/v06-policy) |
| How to run and test an application | [Compose and Helm](guides/v06-deployment), [in-memory tests](guides/v06-testing) and [operational evidence](evidence/v06-operations) |
| How to upgrade both SDKs | [Migration and rollback](guides/v06-migration) and [paired changelog](guides/v06-changelog) |
| Current implementation and release gates | [Delivery plan](review/delivery/plan) |

## Use the released SDKs

Start with the [v0.5.0 release](https://github.com/techsavvyash/heimdall/releases/tag/sdk/go/v0.5.0) and the [[reference-quickstart|Ledger and Support quickstart]]. See [[design/index|reference contracts]] for existing behavior and [[archive/index|the archive]] for verification records.
