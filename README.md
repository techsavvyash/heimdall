# Heimdall

Heimdall embeds authentication and authorization in TypeScript and Go product backends. ZITADEL verifies identities. OpenFGA holds authoritative workspace membership and relationships. PostgreSQL stores bound sessions, revocations, the managed write journal and durable audit records. Products own their screens, business data and integration endpoints.

## [Heimdall v0.6.0](https://github.com/techsavvyash/heimdall/releases/tag/sdk/go/v0.6.0)

Download the [TypeScript tarball](https://github.com/techsavvyash/heimdall/releases/download/sdk/go/v0.6.0/techsavvyash-heimdall-sdk-0.6.0.tgz) into your application directory and [verify the checksum](docs/content/guides/v06-migration.md#select-and-verify-the-paired-artifacts). Use the command for your backend.

```sh
npm install ./techsavvyash-heimdall-sdk-0.6.0.tgz
go get github.com/techsavvyash/heimdall/sdk/go@v0.6.0
```

Start with [local deployment using Compose or Helm](docs/content/guides/v06-deployment.md), then [configure sign-in](docs/content/guides/v06-identity.md) and [enforce permissions](docs/content/guides/v06-decisions.md). TypeScript offers Promise and Effect entry points. The [in-memory test helpers](docs/content/guides/v06-testing.md) support product tests in both languages.

- [Workspaces and roles](docs/content/guides/v06-roles.md) and [resource grants](docs/content/guides/v06-resources.md)
- [Agent credentials](docs/content/guides/v06-agents.md), [delegation and instructions](docs/content/guides/v06-delegation.md) and [outbound calls](docs/content/guides/v06-outbound.md)
- [Migrate from v0.5.0](docs/content/guides/v06-migration.md), [paired changelog](docs/content/guides/v06-changelog.md) and [release rehearsal](tests/release/README.md)

Heimdall v0.6.0 requires immediate revocation for every enabled profile. Review the migration guide before upgrading clients that previously supplied a bearer token directly. See the [verification report](docs/content/evidence/v06-release.md) for the release checks and scope.

## Start working

Development requires Node 24, pnpm 12.10.1 and Go 1.24 or newer.

```sh
nvm use
pnpm install --frozen-lockfile
pnpm run check
```

`pnpm install --frozen-lockfile` installs the local pre-commit and pre-push hooks. Hook checks require Node 24 and Go on your shell's PATH. Use `nvm use` before committing or pushing.

## Commands

| Command               | Purpose                                                     |
| --------------------- | ----------------------------------------------------------- |
| `pnpm run check:fast` | Formatting, lint, types, unused code, Go formatting and vet |
| `pnpm test`           | TypeScript tests with Vitest                                |
| `pnpm run test:watch` | Vitest watch mode                                           |
| `pnpm run test:go`    | Go tests with race detection                                |
| `pnpm run build`      | Rolldown bundle and TypeScript declarations                 |
| `pnpm run check`      | Full local, pre-push and CI gate, including Quartz build    |
| `pnpm run format`     | Format owned workspace files with Oxfmt                     |
| `pnpm run docs:dev`   | Preview Quartz at localhost:8080                            |

## Layout

```text
contracts/fixtures/       Shared language-independent behavior fixtures
policies/tenant-rbac/     Authorization model and assertions
sdk/typescript/          Rolldown, Oxlint, Oxfmt, Vitest and strict TypeScript
sdk/go/                  Go module, gofmt, go vet and race-enabled tests
examples/ledger/          TypeScript Ledger product integration
examples/support/         Go Support product integration
tests/integration/       Cross-service scenarios
tests/release/           Installed consumers, recovery rehearsal and proof collection
deploy/local/            Local Compose and Kind deployment
deploy/helm/             Helm chart for the backing services
scripts/                 Workspace checks and hook installation
.githooks/               Fast pre-commit and full pre-push checks
docs/                    Quartz site in the pnpm workspace
```

See [the documentation index](docs/content/documentation.md), [shared SDK contract](docs/content/design/shared-sdk-contract.md), and [task list](docs/content/design/task-list.md). See the [adapter design](docs/content/design/built-in-adapters.md) for PostgreSQL integration boundaries. Read [AGENTS.md](AGENTS.md) for the agent feedback loop.

## Dependency policy

`pnpm-workspace.yaml` includes the TypeScript SDK and Quartz. `minimumReleaseAge: 43200` requires releases to be at least 30 days old, including transitive dependencies. Strict mode rejects versions that cannot satisfy the age limit. Both projects share one frozen lockfile.

Visit the [homepage](https://heimdall-rust.vercel.app/) or [read the documentation](https://heimdall-rust.vercel.app/documentation) for design decisions, integration guides and deployment evidence.
