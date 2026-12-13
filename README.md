# <img src="packages/homepage/src/helm.svg" width="36" height="36" alt="" /> Heimdall

**Authentication and authorization for humans and AI agents in TypeScript and Go.** Heimdall runs inside your backend. You build the sign-in screens, define permissions and own the business data. The SDK verifies identities, enforces access in the selected workspace and records each decision.

[Homepage](https://heimdall-rust.vercel.app/) · [Documentation](https://heimdall-rust.vercel.app/documentation) · [Run the demo](https://heimdall-rust.vercel.app/guides/v06-deployment) · [v0.6.0 release](https://github.com/techsavvyash/heimdall/releases/tag/sdk/go/v0.6.0)

## Install v0.6.0

### TypeScript

Use Node.js 24 or newer. The [npm package](https://www.npmjs.com/package/@techsavvyash/heimdall-sdk/v/0.6.0) exposes a Promise API and an [Effect entry point](https://heimdall-rust.vercel.app/review/contracts/effect).

```sh
npm install @techsavvyash/heimdall-sdk@0.6.0
```

For a file-based install, [download and verify the GitHub tarball](https://heimdall-rust.vercel.app/guides/v06-migration#typescript).

### Go

Run this in your application module with Go 1.24 or newer.

```sh
go get github.com/techsavvyash/heimdall/sdk/go@v0.6.0
```

**Upgrading from v0.5.0?** Read the [migration and rollback guide](https://heimdall-rust.vercel.app/guides/v06-migration) before changing your database. Version 0.6.0 requires immediate revocation for every enabled profile. Coordinate the cutover across all backend processes because v0.5.0 cannot use the database once protocol 6 is active.

## Try a workspace permission check

A user can publish documents in one workspace and only read them in another. After [authenticating the request](https://heimdall-rust.vercel.app/guides/v06-identity), pass the SDK-issued `actor` to the check. Use the same workspace ID for the check and your product's `publish` operation.

**TypeScript**

```ts
await auth.tenant(workspaceId).require(actor, "document.publish", { signal });
await publish(workspaceId);
```

**Go**

```go
if err := auth.Tenant(workspaceID).Require(ctx, actor, "document.publish"); err != nil {
    return err
}
return publish(ctx, workspaceID)
```

If the check denies access or cannot complete, the write never runs. See the [complete handlers](https://heimdall-rust.vercel.app/guides/v06-decisions#use-the-same-check-from-every-route) for TypeScript, Effect and Go.

To see both outcomes, [run the Documents demo with Compose or Helm](https://heimdall-rust.vercel.app/guides/v06-deployment). Sign in as a reader and try **Publish document**, then repeat as a publisher. You can switch between the [TypeScript](examples/ledger/documents/server.mjs) and [Go](examples/support/cmd/documents/main.go) backends while keeping the same session. For unit tests, use the [in-memory helpers](https://heimdall-rust.vercel.app/guides/v06-testing).

## How it fits together

Multiple products can share one deployment. Give each product and environment its own ZITADEL project, OpenFGA store and application storage scope. A workspace is a tenant inside a product. The [two-product walkthrough](https://heimdall-rust.vercel.app/design/two-product-walkthrough) follows setup, sign-in and enforcement.

| Component    | Responsibility                                                                                  |
| ------------ | ----------------------------------------------------------------------------------------------- |
| ZITADEL      | Human and machine identities, sign-in and enterprise federation                                 |
| OpenFGA      | Authoritative workspace membership and resource relationships                                   |
| PostgreSQL   | Bound sessions, revocation state, managed writes and durable audit records                      |
| Heimdall SDK | Verify the caller and client, check current permissions and record decisions                    |
| Your product | Render screens, define roles and permissions, scope data access and execute business operations |

- [Configure workspace SSO and enrollment](https://heimdall-rust.vercel.app/guides/v06-identity) · [SAML, OIDC, SCIM and SIEM](https://heimdall-rust.vercel.app/design/enterprise-contract)
- [Manage workspace roles](https://heimdall-rust.vercel.app/guides/v06-roles) · [Grant access to resources](https://heimdall-rust.vercel.app/guides/v06-resources)
- [Authenticate agents](https://heimdall-rust.vercel.app/guides/v06-agents) · [Delegate authority or issue instructions](https://heimdall-rust.vercel.app/guides/v06-delegation) · [Guard outbound calls](https://heimdall-rust.vercel.app/guides/v06-outbound)

## Develop Heimdall

Use Node.js 24, pnpm 12.10.1 and Go 1.24 or newer. From the repository root, run

```sh
nvm use
pnpm install --frozen-lockfile
pnpm run check
```

The install sets up the tracked Git hooks. The pnpm workspace shares one frozen lockfile and enforces a 30-day minimum dependency release age.

| Command                                       | Purpose                                                                                   |
| --------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `pnpm run check:fast`                         | Run the pre-commit checks for formatting, lint, types, boundaries, unused code and Go vet |
| `pnpm test` · `pnpm run test:watch`           | Run the TypeScript and homepage tests or watch the TypeScript suite                       |
| `pnpm run test:go`                            | Run uncached Go tests with the race detector                                              |
| `pnpm run build` · `pnpm run check:package`   | Bundle the TypeScript SDK and verify it in isolated consumers                             |
| `pnpm run check`                              | Run the full pre-push checks, including the documentation build                           |
| `pnpm run homepage:dev` · `pnpm run docs:dev` | Preview the homepage and docs in separate terminals                                       |

[Development workflow](AGENTS.md) · [Website and Vercel](docs/README.md) · [Release verification](https://heimdall-rust.vercel.app/evidence/v06-release) · [Reproduce the release checks](tests/release/README.md)
