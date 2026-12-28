---
title: Release notes
---

[Heimdall v0.7.0](https://github.com/techsavvyash/heimdall/releases/tag/sdk/go/v0.7.0) ships the [TypeScript tarball](https://github.com/techsavvyash/heimdall/releases/download/sdk/go/v0.7.0/techsavvyash-heimdall-sdk-0.7.0.tgz) and the Go module `github.com/techsavvyash/heimdall/sdk/go@v0.7.0`. [Install the SDK](documentation#install-the-sdk) or [upgrade an existing installation](operations/upgrade).

See the [shared SDK changelog](https://github.com/techsavvyash/heimdall/blob/main/sdk/typescript/CHANGELOG.md) for a version-by-version summary of TypeScript and Go changes.

## OAuth and PKCE in 0.7.0

- [Generate an S256 PKCE pair](identity/devices) with `createPKCE()` in TypeScript or Effect and `NewPKCE()` in Go. Keep the verifier private to one sign-in attempt.
- [Protect an API or hosted MCP endpoint](identity/oauth) with an OAuth access token. The SDK checks its issuer, exact resource URL, calling client and live scopes against a verified consent link, an existing bound session and current workspace permissions. A final refusal after an allow is recorded under the same audit request ID.
- The tested ZITADEL 4.19.4 project supported PKCE sign-in but omitted the requested URL audience. Enable the resource API only with an issuer that returns that audience and supports live introspection.

Both additions are optional. Upgrading from 0.6.x keeps the database schema, session protocol and OpenFGA model unchanged.

## Fixes in 0.6.1

- **TypeScript** now uses the application's [Effect runtime](sdk/effect#match-the-host-runtime). With Effect 4.2.2, `yield* Heimdall` compiles without casts or package overrides. The required peer range is `>=4.1.4 <4.3.0`. If your package manager skips peer installation, add Effect explicitly even for the Promise client.
- **TypeScript and Go** retry the lookup when a newly created ZITADEL project or application briefly returns 404. Setup issues the create request once and saves the client secret once.

Upgrading from 0.6.0 needs no database or authorization model migration. The following cutover steps apply to upgrades from 0.5.0.

## Changes that require migration

- **Immediate revocation for every enabled profile.** Each new protected request and refresh checks the current cutoff on the primary. Move browser, native, CLI and bearer integrations to backend-bound sessions. Use verified credential and task bindings for agents and delegated execution. Unbound legacy ingress must be replaced or disabled. Earlier authorized work may finish.
- **Coordinated PostgreSQL cutover.** The bound runtime requires reader and writer protocol 6 and the selected feature schemas. Start from the checksum-verified managed-v5 baseline, stage the foundation, then drain and retire incompatible processes and credentials before activation. Recover only with compatible binaries, data and models that preserve committed revocations.
- **Explicit scope at activation.** Configure real client registrations, authoritative identity and workload evidence, and the required storage. Set both depth and lifetime before enabling delegation. Bind existing managed resource grants to a proved active membership generation or resolve the grant through an authorized workflow.

## Identity and sessions

- Added headless sign-in steps so product backends can render their own screens. Supported human flows include password sign-in, verified email registration and recovery, and configured tenant SAML and OIDC. Browser, native and CLI registrations have distinct callback and session policies. Native and CLI use S256 PKCE.
- Added policy-controlled public, invitation-only, verified-domain and SCIM enrollment. Current directory state and an approved activation govern SCIM enrollment and reactivation. Strict tenant SSO applies to existing sessions and workspace switches.
- Added session listing, refresh and scoped revocation for a family, a subject or a verified client. Local cutoff and issuer cleanup have separate outcomes. Workspace authentication age and idle settings use revisioned product-controlled policies.
- Added an authorized workspace membership directory for humans and agents, with scoped pagination and optional identity enrichment. The product owns cross-system search and filtering.

## Agents and authorization

- Added logical agent registration, separately revocable machine slots, credential rotation and optional verified SPIFFE workload proof. Registration gives an identity with zero business permissions. Selective credential revocation preserves sibling credentials and memberships.
- Added isolated independent, delegated and instructed execution. Both SDKs keep the actual executor, authority subject and instruction initiator distinct in audit. All four human and agent delegation directions use bounded scope, deadline and ancestry. Revoking a parent cuts off descendants, and dispatch revalidates queued work.
- Added verified client permission ceilings, permission snapshots and ordered batch decisions, with linked durable audit for each evaluated action. An explicit batch accepts up to 256 unique declared workspace permissions. The backend runs a fresh scoped check before protected work.
- Added managed resource incarnations, relation changes and discovery with current membership generations. Both SDKs accept portable typed policies from JSON, YAML and native builders, with trusted per-request facts and backend resolvers. The product owns business facts and consumption.
- Added product-bounded workspace role editing and custom roles with revision checks. Guarded outbound operations authorize the exact effect before product dispatch and capture durable evidence for recovery.

## SDKs and operations

- TypeScript adds the typed `/effect` entry point alongside the Promise API. The two entry points and the Go SDK use the same scoped policy, storage and error contracts. Core constructors, workspace and resource checks, managed membership and ownership operations, and recovery remain available where the deployment meets the current readiness requirements.
- The TypeScript `/testing` entry point and Go `heimdalltest` package allow network-free product tests for supported behavior and report unsupported paths explicitly. Use real adapters for provider, durability and cross-process claims.
- Durable decisions, role and ownership changes, managed write recovery and SIEM delivery retain the shared audit contract. Uncertain dispatched writes keep affected workspaces gated until authoritative reconciliation. SIEM delivery retries preserve immutable event identities.
- Compose and Helm deploy ZITADEL, Login UI and OpenFGA for embedded product backends. The Documents example demonstrates a session handoff between TypeScript and Go against shared deployment state.

## Supported versions and limits

Node 24+ and Go 1.24+ are the SDK runtime baselines. The pinned service set is PostgreSQL 17.11, OpenFGA 1.22.0 and ZITADEL with Login UI 4.19.4. SPIFFE integration requires a trusted verifier for your workload. Operating SPIRE and isolating workload credentials are deployment responsibilities.

Phone-only OTP, SMS authentication, additional identity platforms, directory group-to-role synchronization, arbitrary cross-workspace sharing, extra database adapters and new reporting APIs are outside this release. The product supplies its UI, invitation and consumption workflows, delivery scheduling and connector credentials.

[Configure sign-in](identity/index) · [Check permissions](access/permissions) · [Connect an agent](agents/index)
