# v0.6 PostgreSQL contract staging

`catalog.json` pins the SHA-256 of `0001.sql` and identifies the supported
baseline. Deployments first reach ready session and audit protocol 5 using the
v0.5 migration tooling. The v0.6 staging artifact acquires the existing
deployment lock and checks the exact five historical ledger checksums and
protocol-5 metadata. Run it in a deployment-owned transaction with a verified
checksum and write the pinned version-1 ledger row to
`heimdall_v06.migrations` before committing. If staging is already present,
inspect its exact ledger and state. A failed assertion rolls back the schema
and the ledger together.

Staging leaves the v0.5 schema, data and reader and writer readiness intact. The
new schema starts in `staged` with its protocol-6 gate closed. Candidate
consumers use `heimdall_v06.ready(expected_checksum, 6, 6)`. The expected
checksum is code-pinned. The query checks both ledgers and protocol markers on
a writable primary in one statement. Runtime permissions for that query are
schema usage, metadata SELECT and execution of `ready` and
`source_history_matches`. The deployment role owns metadata changes.

## Activation order

1. Verify the backup, historical catalog and feature-specific readiness.
   Install additive feature storage while the candidate gate remains closed.
2. Gate affected authorization scopes and drain incompatible readers, writers
   and background jobs. Retire their database admission before cutover.
   Reconcile in-flight operations under their original model and initialize
   each generation binding with safe source evidence. Keep affected scopes
   gated while any mapping is uncertain.
3. After the provider and runtime proofs pass, a coordinated cutover under the
   deployment lock publishes the protocol-6 marker and ledger entry in the
   session namespace together with candidate state `ready`. Current protocol
   6 requires the same pinned foundation checksum in both ledgers. Transition
   the readers and writers together and reopen only independently verified
   scopes. Readers and writers must also enforce the feature-specific barriers
   at admission.
4. Rollback is a coordinated recovery under the same gate. Use binaries,
   stored generations and a model that all enforce the latest committed
   revocations. The legacy protocol remains incompatible with activated
   protocol-6 data.

The SQL in this directory installs the staging state. Production activation
requires the later feature and deployment gates. The compatibility check
covers fresh database admissions. Draining running processes and retiring
their database admission are separate cutover preconditions.

`python3 tests/integration/v06-contract-migration.py` builds the tagged v0.5
migration CLI and stages the v0.6 contract in disposable PostgreSQL. It then
simulates only the compatibility markers of a cutover and verifies readiness
through both SDKs.
