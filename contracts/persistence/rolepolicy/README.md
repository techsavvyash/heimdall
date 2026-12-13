# Workspace role policy persistence

Install the role policy schema in the same PostgreSQL database as the managed workspace catalog. Apply it in a deployment-owned transaction after managed migrations 0001 through 0004 and their required session and audit migrations. The application must use the managed generation profile. The runtime verifies readiness and never installs the schema.

From `sdk/go`, set `HEIMDALL_MIGRATION_DATABASE_URL` to the deployment-owned application database and run the checksum-pinned installer.

```sh
go run ./cmd/heimdall-migrate --initialize-rolepolicy-schema --writers-drained --sql ../../contracts/persistence/rolepolicy/0001.sql
go run ./cmd/heimdall-migrate --status rolepolicy
```

The installer requires the ready managed generation catalog and records the migration checksum in the same transaction as the new schema. The status command reads the catalog and verifies the workspace and operation guards. An exact reinstall verifies the existing receipt, including after a lost commit acknowledgement. Resolve an incompatible or unledgered schema before enabling the runtime.

Grant the runtime role usage of the schema, select on the metadata and state tables, and insert and update on policies and operations. The existing managed workspace runtime privileges are required to reserve and settle the workspace gate. Keep schema changes, trigger changes, row deletion and migration ownership outside runtime credentials.

Initialize each affected workspace under its activated manifest and pinned OpenFGA model before serving access. Drain readers that cannot enforce this policy and the workspace gate. A missing, incompatible or blocked policy closes protected access. No raw userset from a caller is accepted. The SDK constructs contextual memberships from the current primary membership generation.

For a model change, the host supplies the current verified model to the role runtime. Supply the previous model resolver for explicit maintenance. The resolver must choose a known deployment artifact and verify its store ID, model ID, model hash and manifest version against the supplied previous binding. Never direct this callback to a model or a service endpoint provided by a workspace administrator. Both pins refer to the same store. Previous-model maintenance writes remain gated until confirmed and durably audited.

Provide trusted old deployment and manifest pairs as `previousDeployments` in TypeScript or `PreviousDeployments` in Go. Use the same product, environment, client, issuer, OpenFGA service and store as the active deployment. Their owner and predefined graph mappings must remain compatible. The SDK validates and compiles the historical inputs before startup I/O. Maintenance looks up the exact stored pin and verifies the published model with the current deployment credential before reserving a migration.

Preview a narrowing before running it. Remove custom role permissions that the new manifest does not allow under the old binding. Before disabling custom roles, remove assignments and retire those roles. Compatible assignments and explicit predefined overrides carry forward. The migration journals at most 100 changed graph relationships. Larger migrations require staged changes while the old binding remains active.
