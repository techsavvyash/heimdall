# v0.6.0 acceptance inventory

`contracts/requirements/v0.6.json` names the proofs for the 30 reviewed scenarios. Each scenario links its contract, delivery phase and owning GitHub issue. Each case name is the stable test identifier within its scenario. Use `sdk` for an independent TypeScript and Go result and `pair` for all four ordered writer/reader pairs. A pair requires two processes even when both use the same SDK.

Run from the repository root with Node 24.

```sh
node tests/acceptance/check.mjs
node --test tests/acceptance/*.test.mjs
node tests/acceptance/check.mjs plan candidate.json
node tests/acceptance/check.mjs qualify candidate.json results.json
```

The first command checks structure and prints the inventory digest. Planning expands the required evidence before runners start. Save that output with the candidate. Qualification compares the submitted records to a fresh expansion of the inventory and exits nonzero for missing, duplicate, unexpected, stale, skipped, failed, flaky or inconclusive evidence. Preserve complete previous attempts and explain the fix or infrastructure recovery before starting a new run with its own ID.

## Candidate and results

Prepare the candidate independently of the observed results. Use the following fields in `candidate.json`.

| Field                             | Value                                                                                                                |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `version`, `kind`                 | `0.6.0` and `release`                                                                                                |
| `runId`, `commit`                 | A unique qualification attempt ID and full Git commit SHA                                                            |
| `inventoryDigest`                 | The digest from the structural check                                                                                 |
| `artifactDigests`                 | A SHA-256 digest with the `sha256:` prefix for each of `ts`, `go` and `cli`                                          |
| `modelRevision`, `schemaRevision` | Identifiers for the exact policies and schemas being verified                                                        |
| `services`                        | Pinned versions or SHA-256 digests for `postgres`, `openfga`, `zitadel`, `siem`, `compose`, `helm` and `kubernetes`  |
| `features`                        | Boolean `sms` and `spiffe` choices. Enabling each requires its live cases. Disabling each requires refusal evidence. |

`results.json` is an object with a `records` array. Each record uses these fields.

| Field                             | Value                                                                                                                                                                  |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`, `candidateDigest`           | Expanded ID and candidate digest from the plan                                                                                                                         |
| `status`, `source`                | Observed terminal status and the planned source. Only `passed` qualifies. A `fixture` source applies exclusively to offline contract cases.                            |
| `provenance`                      | Observed `commit`, `artifactDigests`, `modelRevision`, `schemaRevision` and the observed `services` subset named by the plan                                           |
| `processes`                       | Ordered array of `{ "id": "...", "sdk": "ts" }` or Go equivalents using `go`                                                                                           |
| `operationId`, `scope`, `runLink` | Sanitized operation identifier, `product`, `environment` and `workspace` IDs with a `test-` prefix, and an HTTPS execution link without credentials, query or fragment |
| `outcome`, `observations`         | Observed outcome and a boolean for each named observation. Capture independent storage, dispatch and audit checks through the runner.                                  |
| `receiptIds`                      | Redacted receipt references. Supply at least one when the case requires a durable decision, receipt or audit.                                                          |

Produce results in trusted runners and retain the sanitized logs behind each run link. The offline comparison checks claims against the supplied candidate and inventory. Live execution, log authenticity and Railway deployment still need their phase evidence.

## Setup result

Node v24.13.1, pnpm 12.10.1 and Go 1.26.11. The structural check found 30 scenarios, 146 atomic cases and 942–950 required results depending on SMS and SPIFFE. The Node suite simulated a complete 942-result run, removed the Go → TypeScript native revocation result and detected the exact missing ID. It also checked that a complete `synthetic` candidate cannot qualify. Service, deployment and release proof remain open.

`pnpm install --frozen-lockfile` succeeded. `pnpm test` passed 1,841 TypeScript tests and skipped 155. `pnpm run test:go` passed the uncached Go race suite, including the shared contract package. The 10 tests under `tests/acceptance` passed without skips.
