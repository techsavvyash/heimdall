# PostgreSQL session runtime probe

Apply the workspace setup from the repository root with Node 24, pnpm 12.10.1, Go 1.24 or newer and Docker. Run the stateful probe with:

```sh
node tests/sessions/probe.mjs
```

The probe starts PostgreSQL 18.6 on a loopback port, activates the retained v0.6 schema with the binding and directory migrations, creates a runtime database role and builds isolated TypeScript and Go workers in a temporary directory. It runs all four ordered pairs. The driver communicates over private pipes and exercises the production runtime with a controlled local provider port. Credentials, connection strings and handles are excluded from results.

The probe covers policy tightening, revision gaps, expiry, provider- and database-side outages, encrypted token rotation, mixed-language readers and cursors, scoped revocations, audit rollback, directory reactivation without session revival, and calls in flight at a cutoff. The live provider authorization-code exchange, native system-browser S256 PKCE and CLI integration require the separate identity-provider and public SDK tests. This probe does not qualify the real ZITADEL profiles or the release.

The focused SDK tests also read `contracts/fixtures/sessions/runtime-v1.json`. To run their stateful cases, apply both migrations to a disposable PostgreSQL database and export its URL as `HEIMDALL_SESSION_TEST_DB`.

```sh
pnpm test test/sessions-v06.test.ts
go -C sdk/go test -race -count=1 ./internal/sessionsv06 ./internal/binding
```
