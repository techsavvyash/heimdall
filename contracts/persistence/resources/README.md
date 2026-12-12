# Resource relationship persistence

Install the checksum-pinned migration in a deployment-owned transaction after upgrading to [managed membership generations](../managed/README.md#membership-generations). Drain incompatible SDK readers and writers before enabling managed resource operations. The SDK checks primary readiness and never runs the migration.

From `sdk/go`, set `HEIMDALL_MIGRATION_DATABASE_URL` to the deployment-owned application database and run the checksum-pinned installer.

```sh
go run ./cmd/heimdall-migrate --initialize-resources-schema --writers-drained --sql ../../contracts/persistence/resources/0001.sql
go run ./cmd/heimdall-migrate --status resources
```

The installer requires the ready managed generation catalog and records the migration checksum in the same transaction as the new schema. The status command reads the catalog and verifies the resource uniqueness and gate operations. An exact reinstall verifies the existing receipt, including after a lost commit acknowledgement. Resolve an incompatible or unledgered schema before enabling the runtime.

Use the normal managed workspace and audit privileges. Add the following grants for the application role. Deploy the TypeScript and Go reader and writer profile together.

```sql
GRANT USAGE ON SCHEMA heimdall_resources TO heimdall_runtime;
GRANT SELECT ON ALL TABLES IN SCHEMA heimdall_resources TO heimdall_runtime;
GRANT INSERT, UPDATE ON heimdall_resources.incarnations, heimdall_resources.operations TO heimdall_runtime;
GRANT INSERT, UPDATE, DELETE ON heimdall_resources.assignments TO heimdall_runtime;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA heimdall_resources TO heimdall_runtime;
```

Each operation holds the managed workspace mutation gate from its durable dispatch marker through authoritative graph readback and confirmation. Completion applies restrictive metadata and releases that same gate in one database transaction after the required audit commits. Authorized suspension can leave a blocked workspace suspended during recovery. Losing a write response or confirmation requires recovery even if the store already shows the desired tuples.

Recovery requires a deployment-verified proof that prior writers and outstanding graph requests have drained. The proof verifier receives the operator, operation, resource, workspace gate revision and pinned model. The journal stores a proof digest and the reconciled receipt. Recovery verifies the original expected edges with higher consistency. A mismatch keeps the workspace blocked until an authorized operator reconciles the graph under deployment controls. The recovery path sends no graph mutation. A matching read, restarts and expired leases by themselves supply no proof.

OpenFGA stores the verified parent and relationship tuples. Direct user assignments use a separate subject key for each membership generation. A workspace-members assignment continues to follow the live workspace member userset. The metadata table applies the exclusive expiration boundary to both kinds. The immutable creator fact uses a separately derived graph object so removal, rejoin and expiry leave authorship available for exclusions. An initialized positive creator assignment follows the original member lifetime.

The product owns the current immutable incarnation for a business record. Retirement removes its graph parent and preserves a tombstone. Historical edges and inactive membership-generation assignments can remain in the graph. A retired incarnation cannot be initialized again. A reused business ID needs a new incarnation. An incarnation is unique within its product, environment, workspace, and type even after retirement. A compatible graph model or policy revision reuses the existing incarnation layout. Changing the store, creator mapping, or direct relation layout requires migrating the existing incarnation mappings while their workspaces are closed. Replay and recovery remain bound to the exact model and policy recorded by the operation.
