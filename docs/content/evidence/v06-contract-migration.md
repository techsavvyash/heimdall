---
title: "v0.6 Phase 1 portable contract and PostgreSQL migration"
date: 2026-12-12
---

[#76](https://github.com/techsavvyash/heimdall/issues/76) · Local implementation evidence for the portable record format and PostgreSQL compatibility gate.

The TypeScript and Go SDKs consumed the same fixtures for registered clients, session families, credentials, execution modes, membership generations and policy revisions. Both rejected incorrect product, environment and workspace references, stale or future revisions, unknown kinds and malformed records. Negative wire fixtures covered fractional tokens that would round to integers in JavaScript, out-of-range integers, duplicate keys, equivalent escaped duplicate keys and malformed Unicode. Existing canonical human identity fixtures remain in the shared suite.

The PostgreSQL probe built and used the migration CLI from `sdk/go/v0.5.0` (annotated tag `1a4ec3587c8f976dad06acc09170dfad3c92f170`, commit `36dba669272e89ffd5567bc8ae6644606140c6ad`). That CLI initialized the schema and applied the release's own migrations through audit protocol 5. The pinned v0.6 schema staged alongside the tagged baseline. The baseline CLI and both SDK readiness checks continued admitting protocol 5 while v0.6 stayed closed. Three synthetic session and login records across two products and two environments retained the same row fingerprints. A wrong source version, altered historical checksum and injected transaction failure each left the candidate namespace absent.

The probe then published a hypothetical cutover marker on the disposable database. Both SDKs accepted protocol 6 and refused protocol 5. The tagged migration CLI independently rejected protocol 5. Publishing either marker by itself kept the gate closed. Incorrect reader or writer versions, a read-only connection, missing or changed ledger rows, widened compatibility ranges and an interrupted marker were all refused. A role with read access could verify readiness and could neither change compatibility state nor remove a ledger row.

## Reproduction

The local run used Node 24.13.1, pnpm 12.10.1, Go 1.26.11 on arm64, Vitest 5.0.3, Python 3.9.6 and Docker client 28.1.1 with server 24.0.2. PostgreSQL reported `18.6 (Debian 18.6-1.pgdg12+2)` from image `postgres:18.6-bookworm@sha256:f1ea2a1a4fb7b68d4836be1fdcb8a6466a89b072158bf9d97663600538c294c5`. A separate run with the pinned `postgres:17.11-alpine@sha256:3540c0362c809df084ffac0ae69fe794515f9de92692f02178bcdce0ef0302ac` image passed the same staged and cutover checks. Set `HEIMDALL_PROBE_POSTGRES_IMAGE` to that image to repeat it. The staging SQL SHA-256 was `ef6d6f07c2541055a12cfe9231133a4d549035a776ef06dc5802878e17c55904`.

```sh
source "$HOME/.nvm/nvm.sh"
nvm use
export PATH="$HOME/.local/share/mise/installs/pnpm/12.10.1:$PATH"
export GOTOOLCHAIN=go1.26.11
pnpm install --frozen-lockfile
pnpm --filter @techsavvyash/heimdall-sdk exec vitest run test/v06-record.test.ts test/v06-postgres-readiness.test.ts test/schema-contract.test.ts
go -C sdk/go test -race -count=1 ./internal/contract ./internal/postgres -run 'TestV06PortableRecords|TestSharedSchemas|TestV06Readiness'
python3 tests/integration/v06-contract-migration.py
pnpm run check:fast
```

The focused Vitest run passed 306 tests and skipped its live database case. The PostgreSQL probe separately passed that case in both staged and simulated cutover states, along with its Go counterpart and direct database controls. The Go focused suites and workspace `check:fast` passed. The Knip configuration reported its existing redundant recovery test entry hint.

## Remaining phase proof

The evidence covers records and compatibility metadata on a single disposable PostgreSQL instance. Provider-backed immediate revocation, draining live application processes, a production activation tool, combined-branch qualification and Railway runtime verification remain release gates. The compatibility marker published by the probe was confined to the disposable database.
