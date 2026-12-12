---
title: Agreed design and implementation gates
date: 2026-12-12
---

This record combines the baseline contracts with accepted v0.6.0 changes. [[review/scope|Scope and design decisions]] records D1–D6 and the remaining proof obligations. The [[release-contract]], [[audit-contract]] and [[enterprise-contract]] remain the baseline.

## Locked decisions

| Decision | Selected behavior | Consequence |
| --- | --- | --- |
| Deployment | ZITADEL and OpenFGA; SDKs in product processes | No Heimdall wrapper service |
| Languages | TypeScript with Effect and Go together | Shared behavioral fixtures and release parity. Retain the compatible Promise interface alongside typed Effect composition |
| Trust | Product backends are operated by one trusted operator | No promise of isolation from hostile backend owners; end-user tenant isolation remains mandatory |
| Policy authoring for v0.6.0 | Support declarative manifests and composable TypeScript and Go builders | Both produce one versioned policy representation with identical validation and enforcement. See [Resources and attributes](review/authorization/resources) |
| Attribute-based authorization for v0.6.0 | Both SDKs must compose typed, product-supplied attributes with role and relationship checks | Products define the facts and trusted sources. Heimdall validates and evaluates portable conditions consistently across manifests and builders |
| Attribute sources for v0.6.0 | Support trusted per-call values and registered backend resolvers, including both in one check | Evaluate each invocation afresh. Explicit values belong to that call only. The product supplies current values and declares each trusted source |
| Usage and consumption | Products compose time and usage constraints and exclusively define, confirm and record consumption | Heimdall evaluates and audits authorization. Checks never spend a use. No SDK usage counter or consumption API |
| Resource policy | The product alone defines business meaning, authoritative facts and how permissions compose | Heimdall provides reusable authorization primitives, validates the declared policy and enforces it with isolation and audit |
| Products and environments | One ZITADEL project and OpenFGA store per product/environment | Separate audiences/configuration/model rollout; service credentials still need least privilege |
| Cross-directory accounts | Separate tenant-owned accounts for independently administered directories | Approved by the user after Phase 2 evidence; no stable-subject linking or email-based merge in v1 |
| Product membership | Shared sign-in, independently granted memberships | Joining Acme Ledger does not enroll a person in Acme Support |
| Roles for v0.6.0 | Products independently enable editing predefined roles and creating workspace roles | Both SDKs enforce product-defined permission bounds and workspace isolation. See [Workspace roles](review/authorization/roles) |
| Adapters | PostgreSQL sessions and optional managed workspaces | Core interfaces remain supported; see [[design/built-in-adapters]] |
| HTTP | TypeScript Fetch and Go net/http | Framework-specific wrappers are optional later additions |
| Recovery | Explicit reconcile, quarantine uncertain dispatched writes | No lease-as-fencing assumption; safe recovery evidence blocks managed release |
| Revocation | Immediate for every enabled profile from v0.6.0 | Previously authorized work may finish. See [[review/identity/sessions]] |
| Audit | Durable records for every authorization decision, role change and ownership transfer | Required local audit failure blocks protected work; export can recover asynchronously |
| Extensible audit | Validated product/user-configured event definitions | Extensions cannot disable or impersonate mandatory security events |
| First release | Core, adapters, tenant SAML/OIDC, SCIM user lifecycle and SIEM | Enterprise work is a hard release dependency in both SDKs |
| Tooling | Rolldown, Oxlint, Oxfmt, Vitest; pnpm 30-day minimum release age | Existing workspace gates remain required |

## Enrollment requirement for v0.6.0

Both SDKs must support public registration, invitation-only enrollment, verified-domain enrollment and enterprise SCIM provisioning out of the box. Products set defaults and permitted choices. Authorized workspace administrators configure enrollment within those bounds. The four capabilities are required in the library. Each deployment chooses which paths to enable. Existing tenant SAML/OIDC, SCIM user lifecycle and SIEM requirements remain mandatory. See [[review/identity/sign-in|enrollment scenarios and proposed controls]] and [[enterprise-contract]]. This decision records scope, not implementation status.

**Invitation ownership** Invitation-only admission is required. Products own the invitation lifecycle. Heimdall enforces the admission policy and provides verified identity, authorized membership changes, retry safety and audit. Defer a managed invitation API until real integrations demonstrate shared requirements.

## Delegation and revocation requirements for v0.6.0

- **D2** Delegation is disabled until each product supplies both maximum depth and maximum lifetime. No implicit limits. See [[review/identity/agents|delegation rules]].
- **D3** Immediate revocation is mandatory for every enabled profile. Older integrations must migrate or be disabled. This overrides the earlier bounded revocation window and any conflicting compatibility promise. See [[review/identity/sessions|revocation profiles]].

## Session policy requirement for v0.6.0

Both SDKs must support distinct policies per verified application client and runtime configuration within product-defined bounds. The product decides whether enterprise customers can change settings, which controls they receive and who can use them. Workspace administration alone confers no session-policy editing permission. Existing browser defaults remain in effect without overrides. See [[review/identity/sessions|runtime session policy and examples]] for the proposed enforcement contract.

## Agent credential revocation for v0.6.0

Both SDKs must support revoking one authentication credential while keeping the agent and its other credentials active. See [[review/identity/sessions|credential isolation and acceptance cases]].

## Client-wide session revocation for v0.6.0

Both SDKs must let explicitly authorized product operators revoke all existing sessions for one registered client within a product and environment. Preserve sessions for other clients, products and environments. See [[review/identity/sessions|client revocation and incident walkthrough]].

## Workspace directory requirement for v0.6.0

Both SDKs must provide an authorized, paginated workspace directory for human and agent principals, with optional authorized identity enrichment. Products own cross-system search, filtering, sorting, indexing and presentation. Products must be able to use it without copying the identity provider’s user directory. See [[review/identity/sessions|directory queries and data ownership]] for the proposed contract.

## Audit scope for v0.6.0

Retain durable security audit, SIEM delivery and existing registered event support. Defer new custom context, query and custom-event APIs. Products own reporting interfaces over their stored events. See [[review/delivery/adoption|audit storage and product views]].

## In-memory testing for v0.6.0

TypeScript and Go must ship explicit testing utilities so products can exercise application behavior without a network, containers or a database. Verify supported behavior with shared fixtures and keep production authentication isolated. See [[review/delivery/adoption|product testing examples]].

## Deployment tooling for v0.6.0

Ship both Docker Compose for local development and integration tests and a Helm chart for Kubernetes. Both deploy the services used by the embedded SDKs. No Heimdall application server is required. See [[review/delivery/adoption|deployment profiles and verification]].

## What remains to prove, not re-decide

- Pin supported service releases and verify audiences, claims, SCIM lifecycle and credential boundaries.
- Verify strict SSO evidence for new login, existing sessions and tenant switching. Refuse unsupported strict configurations rather than silently allowing fallback.
- Demonstrate uncertain-write quiescence/recovery, atomic storage, mixed-language formats and model migrations.
- Verify provider identity-state freshness, deprovisioning latency, audit crash recovery, sink replay and storage backpressure.
- Finalize concrete schema/crypto/driver/API encodings through implementation review and shared fixtures. These choices must preserve the selected contract.

The default values in [[release-contract]] are design defaults selected to make implementation concrete, not performance measurements or universal compliance guarantees. Runtime evidence can require a documented contract change, but cannot silently weaken first-release scope.

## Deferred scope

Mutually untrusted product operators, cross-workspace sharing, SCIM group-to-role synchronization, additional database adapters and additional SDK languages require separate designs. The v0.6.0 review covers workspace-scoped grants and agent authentication. Infrastructure service credentials for setup/SCIM/export are still necessary and distinct from public service-principal authorization APIs.

```mermaid
flowchart LR
  Decisions[Locked decisions] --> Contract[Shared schemas and fixtures]
  Contract --> Core[TS and Go core plus adapters]
  Contract --> Enterprise[SSO SCIM and SIEM]
  Core --> Evidence[Live safety and parity tests]
  Enterprise --> Evidence
  Evidence --> Release[Both SDKs first release]
```

The earlier discussion and [[explorations/built-in-adapters]] remain historical context. [[review/delivery/plan|The current review plan]] precedes implementation.

## Cross-directory decision accepted

The user accepted separate tenant-owned accounts after reviewing the pinned provider boundary. Shared organizations may still use one issuer/subject across products with independently granted memberships. Independent directories use their own accounts; an account switch replaces identity-bound session context and evaluates only the new principal’s memberships. This resolves the Phase 2 account-model gate without changing canonical identity encoding or adding an alias table. See [[enterprise-contract]].
