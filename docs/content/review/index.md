---
title: "01 · Design review"
aliases:
  - design/explorations/v06/index
---

**[Heimdall v0.6.0](https://github.com/techsavvyash/heimdall/releases/tag/sdk/go/v0.6.0)** ships both SDKs together. Start with the [[guides/documentation|integration guides]] or see the [[evidence/v06-release|948 qualification results and installation checks]].

ZITADEL is the sole identity platform. Phone-only OTP is deferred. The [[review/contracts/provider-trial|local provider results]] guide session and credential revocation tests. The [[evidence/v06-setup|verification setup]] records the baseline and its limits. Follow [[review/delivery/plan|phase progress]] for SDK work.

## Reading order

| Review | What to check |
| --- | --- |
| [1. Identity](review/identity/index) | Custom login, enterprise enrollment, sessions and agents |
| [2. Authorization](review/authorization/index) | Client limits, resources, custom roles and outbound operations |
| [3. Contracts](review/contracts/index) | TS and Go surface, graph model, storage and provider gaps |
| [4. Delivery](review/delivery/index) | Integration, failure scenarios, acceptance criteria and phases |

Start with [[review/scope|the decision register]] for exclusions and the six decisions. Use the [[review/delivery/validation|validation map]] to find the tests, then compare [[review/delivery/plan|each phase with its results]].

## How products integrate

A developer integrates a product once. A single-workspace deployment picks a fixed workspace on the server. A multi-tenant deployment resolves the requested workspace on each request. Both make the same authorization call. Adding a limited client changes configuration and verified context, without adding branches to every handler.

```mermaid
flowchart TB
  Web[Web or mobile] --> A[Editor backend with SDK]
  Job[Agent tool] --> A
  Staff[Support console] --> B[Support backend with SDK]
  A --> ZA[Editor project]
  B --> ZB[Support project]
  subgraph ZITADEL
    ZA
    ZB
  end
  A --> FA[Editor store]
  B --> FB[Support store]
  subgraph OpenFGA
    FA
    FB
  end
  A --> DA[(Editor sessions and audit)]
  B --> DB[(Support sessions and audit)]
```

## Deployment and ownership

Deploy the SDK inside every trusted backend. Share the ZITADEL and OpenFGA installations across products. Give each product and environment its own project, audiences, OpenFGA store and pinned model. Only server code holds service credentials. A phone, desktop UI or integration calls the product API.

| Owner | Authoritative state | Interface to other components |
| --- | --- | --- |
| ZITADEL | Accounts, verified factors, identity sessions and token issuance | SDK verifies identity and provider evidence |
| OpenFGA | Membership, roles, effective relationship graph and resource grants | SDK issues scoped checks and controlled writes |
| Product manifest | Permission vocabulary, role bounds, enabled clients and resource types | SDK compiles a versioned model and validates inputs |
| SDK storage ports | Local sessions, revocation state, audit receipts, managed operation journal and lifecycle gates | PostgreSQL adapter or conforming product ports where supported |
| Product | Resource existence and parent binding, business records, approval workflows and final transaction | Supplies a trusted lookup and acts only after authorization |

A journal records what was attempted. It cannot grant access. A lifecycle gate may refuse access while the graph changes. Rebuilding a member list from a product database cannot establish membership. Never merge identities by matching a phone or email.

## Two products, one deployment

Imagine a document editor and a support console. Both have a workspace called North. Mira signs into both with one shared-directory identity. She edits documents in North, reads documents in South and has no support membership.

1. The editor backend verifies its audience. North permits editing. South permits reading. Choosing South in a URL cannot carry North's role across.
2. A read-only integration obtains its own token for the editor. It sees fewer actions than Mira's interactive session, even on the same record.
3. The support console rejects the editor token. A valid support token still confers no workspace access. A separate membership grant is necessary.
4. Removing North membership takes effect on the next fresh workspace decision. South survives. An explicit editor-wide session revocation affects both editor workspaces. Support remains independent.

For independently administered directories, keep separate issuer and subject bindings. The example assumes one shared identity, never automatic account linking.

## What a developer wires

**Once per deployment** configure trusted issuer, resource audience, clients, manifest, store/model, credentials and durable audit. Prove immediate revocation for every enabled profile. Configure explicit product depth and lifetime limits before enabling delegation. Provide an authoritative resource lookup only for products that use record permissions.

**On each request** authenticate once through the SDK, select the intended workspace, call require, then enforce domain constraints and commit the business transaction. The SDK owns freshness, strict SSO, isolation, client ceilings, policy checks and decision audit. A successful authorization cannot guarantee a later business commit.

**In operations** apply schema and model changes explicitly. Use an existing product job or CLI for reconciliation, directory lifecycle and SIEM export. No new network service or mandatory embedded scheduler.

**Enrollment decision** Products own invitation workflows. Heimdall enforces invitation-only admission and authorized membership changes. See [[review/identity/sign-in|enrollment and invitation binding]].

**Usage decision** Products define, confirm and record consumption. Heimdall checks permissions without spending a use. See [[review/authorization/resources|product-defined limits]].
