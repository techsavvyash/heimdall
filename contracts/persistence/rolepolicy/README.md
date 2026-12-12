# Workspace role policy persistence

Install the role policy schema in the same PostgreSQL database as the managed workspace catalog. Apply it in a deployment-owned transaction after managed migrations 0001 through 0004 and their required session and audit migrations. The application must use the managed generation profile. The runtime verifies readiness and never installs the schema.

Grant the runtime role usage of the schema, select on the metadata and state tables, and insert and update on policies and operations. The existing managed workspace runtime privileges are required to reserve and settle the workspace gate. Keep schema changes, trigger changes, row deletion and migration ownership outside runtime credentials.

Initialize each affected workspace under its activated manifest and pinned OpenFGA model before serving access. Drain readers that cannot enforce this policy and the workspace gate. A missing, incompatible or blocked policy closes protected access. No raw userset from a caller is accepted. The SDK constructs contextual memberships from the current primary membership generation.

For a model change, the host supplies the current verified model to the role runtime. Supply the previous model resolver for explicit maintenance. The resolver must choose a known deployment artifact and verify its store ID, model ID, model hash and manifest version against the supplied previous binding. Never direct this callback to a model or a service endpoint provided by a workspace administrator. Both pins refer to the same store. Previous-model maintenance writes remain gated until confirmed and durably audited.
