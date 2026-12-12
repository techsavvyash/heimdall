# Delegation persistence

Apply the checksum-pinned migration in a deployment-owned transaction before enabling delegations, instructions or bounded execution bindings. Run on the primary with matching version 1 readers and writers. The migration grants no access to the SDK role. Give that role schema usage, SELECT on all three tables, INSERT and UPDATE on records, and INSERT on operation receipts. Keep migration and deletion privileges with the database operator.

Each write locks its product, environment and workspace and commits its versioned record with an operation receipt. TypeScript and Go share the record format and operation digests. A retry with the original operation ID either finds the original receipt or repeats live checks before writing. Read paths resolve the complete lineage from one primary snapshot and use the runtime's live eligibility and authority ports.

Scopes store immutable permission and target pairs. The runtime must supply resource identifiers that preserve the authorized resource incarnation and prove each execution binding before it reaches this store. The store persists proof digests and opaque references.
