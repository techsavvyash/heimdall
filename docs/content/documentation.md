---
title: Heimdall documentation
---

Heimdall adds sign-in, workspace permissions and audit logs to your TypeScript or Go backend. Your application owns its screens and business data. Multiple products can share ZITADEL and OpenFGA while keeping their memberships and policies separate.

**[Run the Documents demo](guides/v06-deployment)** with Compose or Helm. Sign in as a reader and a publisher to see both SDKs enforce the same permissions.

Upgrading from v0.5.0? Read the [[guides/v06-migration|migration and rollback guide]] before changing the database or accepting new sessions.

## Install v0.6.0

For TypeScript, install the [npm package](https://www.npmjs.com/package/@techsavvyash/heimdall-sdk/v/0.6.0) in your application directory with Node 24 or newer.

```sh
npm install @techsavvyash/heimdall-sdk@0.6.0
```

If your build uses a local file, [download and verify the GitHub tarball](guides/v06-migration#typescript). It is identical to the archive served by npm.

For Go, run this in your module with Go 1.24 or newer.

```sh
go get github.com/techsavvyash/heimdall/sdk/go@v0.6.0
```

[Release files and checksums](https://github.com/techsavvyash/heimdall/releases/tag/sdk/go/v0.6.0) · [[guides/v06-changelog|What changed]] · [[evidence/v06-release|Release verification]]

## Build an integration

| I want to… | Start here |
| --- | --- |
| Build custom sign-in screens and manage sessions | [Sign-in and enterprise enrollment](guides/v06-identity) |
| Authorize a request in TypeScript or Go | [Permission checks and batches](guides/v06-decisions) · [TypeScript with Effect](review/contracts/effect) |
| Configure workspace roles and resource access | [Workspace roles](guides/v06-roles) · [Resource grants and attributes](guides/v06-resources) |
| Give an agent its own identity and limit each task | [Agent credentials](guides/v06-agents) · [Delegation and instructions](guides/v06-delegation) |
| Check access before calling an external service | [Outbound guard](guides/v06-outbound) |
| Test my product without starting external services | [In-memory tests](guides/v06-testing) |
| Run two products on the same infrastructure | [Ledger and Support walkthrough](design/two-product-walkthrough) · [Product isolation](design/release-contract) |

## Understand the design

Read the [[review/index|design review]] in order, or jump to [scope and decisions](review/scope), [identity](review/identity/index), [authorization](review/authorization/index), [SDK contracts](review/contracts/sdk) or [graph and storage](review/contracts/state). The [[review/delivery/plan|delivery plan]] links each implementation phase to its test results. See the [[review/delivery/scenarios|acceptance matrix]] for all 30 scenarios and the [[archive/index|archive]] for earlier verification records.
