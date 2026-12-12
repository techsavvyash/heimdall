# Delegation persistence

Apply the checksum-pinned migration in a deployment-owned transaction before enabling delegations, instructions or bounded execution bindings. Run on the primary with matching version 1 readers and writers. The migration grants no access to the SDK role. Give that role schema usage, SELECT on all three tables, INSERT and UPDATE on records, and INSERT on operation receipts. Keep migration and deletion privileges with the database operator.

Each write locks its product, environment and workspace and commits its versioned record with an operation receipt. TypeScript and Go share the record format and operation digests. A retry with the original operation ID either finds the original receipt or repeats live checks before writing. The runtime uses the live eligibility and authority ports without holding a database connection. A primary snapshot revalidates all observed revisions before a decision. Writers revalidate under the workspace lock before saving the record and receipt.

Scopes store immutable permission and target pairs. The runtime must supply resource identifiers that preserve the authorized resource incarnation and prove each execution binding before it reaches this store. The store persists proof digests and opaque references.

An agent command must come from a verified execution. An independently bound grant or instruction records the issuing execution, its eligibility generation and its client. Its targets and expiry fit within that execution. A delegated child likewise stores its issuing execution and parent grant. Restriction and revocation require the original issuing execution and verified proof when the grant carries that reference.

The runtime checks each issuing agent's active execution family and current provider key before granting access through its descendants. The check uses the deployment-scoped execution ID, agent subject and registered client. It does not need the issuing agent's authentication handle.
