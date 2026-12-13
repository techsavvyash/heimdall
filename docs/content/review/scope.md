---
title: Scope and design decisions
---

[[review/index|Design review]] · **v0.6.0 target** · One coordinated release. The existing [[design/decisions|decision record]] and baseline enterprise, recovery and audit guarantees still apply.

## Accepted scope

| Area | Library responsibility | Product responsibility |
| --- | --- | --- |
| Sign-in | Headless steps, identity verification, strict tenant SAML/OIDC, SCIM user lifecycle and enrollment checks | Custom screens, invitation workflow, allowed methods and starting roles |
| Access | Fresh decisions, client ceilings, permission snapshots and per-item batch outcomes | Define permissions, client restrictions and separate transport entry points |
| Agents | Verify executor, bound mode, grant chain, task restrictions and revocation | Operate agents, isolate credentials, define eligible operations and approvals |
| Sessions | Runtime limits by client and workspace, session, principal, client and agent credential controls | Decide which administrators can change policy and provide trusted settings |
| Directory | Authorized membership pages for humans and agents, optional identity enrichment | Search, sort, filter, join business profiles and render results |
| Resources | Portable policy expressions, relationships, exclusions, trusted time and attributes | Define semantics, supply current facts, enforce transactions and confirm consumption |
| Workspace roles | Support editing predefined roles and creating scoped custom roles independently | Set limits and enable either, both or neither |
| Operations | Durable decisions, recovery, SIEM, shared fixtures, testing helpers, Compose and Helm | Run jobs, configure infrastructure and build audit views |

## Boundaries

- No wrapper service, agent runtime, third-party credential store or custom identity provider. External integrations use the product's guarded connector.
- No second user directory, managed invitation workflow or general purpose reporting API. No new custom audit context, audit query or product-event API. Preserve existing registered events.
- No counters or consumption API. A decision never consumes an entitlement. No raw tuple writer, tenant-authored executable policy or arbitrary cross-workspace grants.
- SPIFFE is optional. Any deployment must prove the requested identity and isolation guarantees or reject that profile. Directory group synchronization remains outside scope.

## D1–D6 decision record

These choices govern v0.6.0 implementation. A closed design decision is distinct from a passing provider or release test. Defaults are configurable where noted.

| ID | Decision | Required evidence |
| --- | --- | --- |
| [D1 · Provider](review/contracts/providers) | Use ZITADEL as the sole identity platform. Defer phone-only OTP. No second issuer or fork. Reject unproven profiles | Custom sign-in, client and machine attribution, strict SSO, SCIM and immediate revocation. See the [provider trial](review/contracts/provider-trial) |
| [D2 · Delegation](review/identity/agents) | Require explicit product depth and lifetime limits before enabling delegation. Isolate credentials and revalidate queued work | All four principal combinations, parent revocation, expiry, cycle rejection and cross-task isolation |
| [D3 · Revocation](review/identity/sessions) | Immediate revocation for every enabled profile. Migrate or disable incompatible integrations before activation | Old families fail after refresh. Sibling sessions or credentials remain usable |
| [D4 · Policy](review/authorization/resources) | Shared typed operators, safe integers, UTC milliseconds, explicit subjects and fresh membership generations | Both SDKs produce equivalent decisions, audit meaning and errors |
| [D5 · Recovery](review/contracts/state) | Pause affected workspaces on uncertain graph writes. Verify writer quiescence and reconcile before reopening | Late write, lost reply, failed recovery and tenant isolation tests |
| [D6 · Compatibility](review/contracts/sdk) | Preserve compatible v0.5.0 APIs. D3 takes precedence over legacy behavior. Publish one paired v0.6.0 release | Installed npm, tarball and Go consumers, upgrade and rollback rehearsal |

[[review/delivery/scenarios|Acceptance matrix]] · [[review/delivery/plan|Next · Validation and engineering setup]]
