---
title: Heimdall v0.6.0 changelog
---

v0.6.0 is one paired TypeScript and Go release from v0.5.0. The target artifacts are `@techsavvyash/heimdall-sdk@0.6.0` with its checksummed ESM tarball and the Go module at `sdk/go/v0.6.0`. The three operator commands now report their version with `--version`. Publication and production cutover require separate approval. Follow the [[guides/v06-migration|migration guide]] to verify and adopt the pair.

## Changes that require migration

- **Immediate revocation for every enabled profile.** Each new protected request and refresh checks the current cutoff on the primary. Move browser, native, CLI and bearer integrations to backend-bound sessions. Use verified credential and task bindings for agents and delegated execution. Unbound legacy ingress must be replaced or disabled. Earlier authorized work may finish.
- **Coordinated PostgreSQL cutover.** The candidate bound runtime requires reader and writer protocol 6 and the selected feature schemas. Start from the checksum-verified managed-v5 baseline, stage the foundation, then drain and retire incompatible processes and credentials before activation. Recover only with compatible binaries, data and models that preserve committed revocations.
- **Explicit scope at activation.** Configure real client registrations, authoritative identity and workload evidence, and the required storage. Set both depth and lifetime before enabling delegation. Bind existing managed resource grants to a proved active membership generation or resolve the grant through an authorized workflow.

## Identity and sessions

- Added headless sign-in steps so product backends can render their own screens. Supported human flows include password sign-in, verified email registration and recovery, and configured tenant SAML and OIDC. Browser, native and CLI registrations have distinct callback and session policies. Native and CLI use S256 PKCE.
- Added policy-controlled public, invitation-only, verified-domain and SCIM enrollment. Current directory state and an approved activation govern SCIM enrollment and reactivation. Strict tenant SSO applies to existing sessions and workspace switches.
- Added session listing, refresh and scoped revocation for a family, a subject or a verified client. Local cutoff and issuer cleanup have separate outcomes. Workspace authentication age and idle settings use revisioned product-controlled policies.
- Added an authorized workspace membership directory for humans and agents, with scoped pagination and optional identity enrichment. The product owns cross-system search and filtering.

See the [[guides/v06-identity|identity integration guide]] and [[design/enterprise-contract|enterprise contract]].

## Agents and authorization

- Added logical agent registration, separately revocable machine slots, credential rotation and optional verified SPIFFE workload proof. Registration gives an identity with zero business permissions. Selective credential revocation preserves sibling credentials and memberships.
- Added isolated independent, delegated and instructed execution. Both SDKs keep the actual executor, authority subject and instruction initiator distinct in audit. All four human and agent delegation directions use bounded scope, deadline and ancestry. Revoking a parent cuts off descendants, and dispatch revalidates queued work.
- Added verified client permission ceilings, permission snapshots and ordered batch decisions, with linked durable audit for each evaluated action. An explicit batch accepts up to 256 unique declared workspace permissions. The backend runs a fresh scoped check before protected work.
- Added managed resource incarnations, relation changes and discovery with current membership generations. Both SDKs accept portable typed policies from JSON, YAML and native builders, with trusted per-request facts and backend resolvers. The product owns business facts and consumption.
- Added product-bounded workspace role editing and custom roles with revision checks. Guarded outbound operations authorize the exact effect before product dispatch and capture durable evidence for recovery.

See the [[guides/v06-agents|agent guide]], [[guides/v06-delegation|delegation guide]], [[guides/v06-decisions|decision guide]], [[guides/v06-resources|resource guide]], [[guides/v06-roles|role guide]] and [[guides/v06-outbound|outbound guide]].

## SDKs and operations

- TypeScript adds the typed `/effect` entry point alongside the Promise API. The two entry points and the Go SDK use the same scoped policy, storage and error contracts. Core constructors, workspace and resource checks, managed membership and ownership operations, and recovery remain available where the deployment meets the current readiness requirements.
- The TypeScript `/testing` entry point and Go `heimdalltest` package allow network-free product tests for supported behavior and report unsupported paths explicitly. Use real adapters for provider, durability and cross-process claims.
- Durable decisions, role and ownership changes, managed write recovery and SIEM delivery retain the shared audit contract. Uncertain dispatched writes keep affected workspaces gated until authoritative reconciliation. SIEM delivery retries preserve immutable event identities.
- Compose and Helm deploy ZITADEL, Login UI and OpenFGA for embedded product backends. The Documents example demonstrates a session handoff between TypeScript and Go against shared deployment state.

See the [[guides/v06-testing|testing guide]], [[guides/v06-deployment|deployment guide]] and [[design/audit-contract|audit contract]].

## Scope limits and qualification

Node 24+ and Go 1.24+ are the SDK runtime baselines. The pinned service set is PostgreSQL 17.11, OpenFGA 1.22.0 and ZITADEL with Login UI 4.19.4. The SPIFFE evidence uses verified mutual TLS peers and separate keys for one workload. Operating SPIRE and isolating workload credentials are deployment responsibilities.

Phone-only OTP, SMS authentication in this candidate, additional identity platforms, directory group-to-role synchronization, arbitrary cross-workspace sharing, extra database adapters and new reporting APIs remain deferred. The product supplies its UI, invitation and consumption workflows, delivery scheduling and connector credentials.

The [[evidence/v06-contract-migration|migration checkpoint]], [[evidence/v06-identity|identity checkpoint]], [[evidence/v06-authority|authority checkpoint]], [[evidence/v06-policy|policy checkpoint]] and [[evidence/v06-operations|operational checkpoint]] identify the revisions and services exercised. The [[evidence/v06-release|paired release rehearsal]] identifies the exact candidate. The [release issue](https://github.com/techsavvyash/heimdall/issues/91) tracks approval, publication and public installation verification.
