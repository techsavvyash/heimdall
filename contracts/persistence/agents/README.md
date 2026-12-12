# Agent storage for the v0.6 prerelease

This is an additive migration for the v0.6 development branch. The agent SDKs
use the same PostgreSQL tables and binding function. The deployment owns
migration, grants, and cutover. SDK constructors check readiness.

## Install on the writable primary

1. Bring the database to an active v0.6 identity baseline with retained audit,
   the bound-session tables from `bindings/0001.sql` through
   `bindings/0003.sql`, and `sign-in/0001.sql`. Follow the
   [v0.6 staging and activation instructions](../v06/README.md).
2. Verify the backup and deployment configuration. Drain incompatible managed
   readers, writers, and jobs, including external OpenFGA writers. Follow the
   [managed membership generation upgrade](../managed/README.md#membership-generations).
   Confirm managed database version 4 with reader and writer protocol 6.
3. While incompatible writers remain drained, apply
   [delegation/0001.sql](../delegation/0001.sql) and [agents/0001.sql](0001.sql)
   in that order in a deployment-owned transaction. The public execution API
   uses the delegation namespace for task records and receipts, including
   independent tasks. Apply the runtime grants below before restoring traffic.

Run from the repository root with the deployment database URL already supplied
securely to the migration process.

```sh
psql --set=ON_ERROR_STOP=1 --single-transaction \
  --dbname "$HEIMDALL_MIGRATION_DATABASE_URL" \
  --file contracts/persistence/delegation/0001.sql \
  --file contracts/persistence/agents/0001.sql
```

Record the exact artifact checksums and outcome in the deployment journal. These
files create schemas. After a lost commit response, inspect both schemas and
the deployment journal on the primary before attempting another install. Keep
affected ingress gated until the applied state and serving versions are known.

## Additional runtime grants

Keep the existing managed protocol-6, bound-session, and audit grants. The
binding store requires schema usage and execution of
`heimdall_bindings.apply(jsonb)` and
`heimdall_bindings.current_binding(bytea,bigint,text,text,text,text,text,text)`.
The agent path uses the existing binding tables for epoch locks, flows,
credential slots, families, proof digests, and cutoff receipts. In particular,
the runtime's binding grants must allow updating `heimdall_bindings.slots.retired`.

For a dedicated runtime role named `heimdall_runtime`, add these privileges.

```sql
GRANT USAGE ON SCHEMA heimdall_agents, heimdall_delegation TO heimdall_runtime;
GRANT EXECUTE ON FUNCTION heimdall_agents.apply(jsonb) TO heimdall_runtime;

GRANT SELECT ON heimdall_agents.agents, heimdall_agents.credentials,
  heimdall_agents.receipts, heimdall_agents.cleanup_targets,
  heimdall_agents.challenges, heimdall_agents.families TO heimdall_runtime;
GRANT INSERT ON heimdall_agents.agents, heimdall_agents.credentials,
  heimdall_agents.receipts, heimdall_agents.cleanup_targets,
  heimdall_agents.challenges, heimdall_agents.families TO heimdall_runtime;
GRANT UPDATE (disabled) ON heimdall_agents.agents TO heimdall_runtime;
GRANT UPDATE (cleanup) ON heimdall_agents.credentials TO heimdall_runtime;
GRANT UPDATE (assertion_digest), DELETE ON heimdall_agents.challenges TO heimdall_runtime;

GRANT SELECT ON heimdall_delegation.schema_metadata, heimdall_delegation.records,
  heimdall_delegation.operation_receipts TO heimdall_runtime;
GRANT INSERT ON heimdall_delegation.records, heimdall_delegation.operation_receipts
  TO heimdall_runtime;
GRANT UPDATE (revision, body) ON heimdall_delegation.records TO heimdall_runtime;
```

The agent function runs with the caller's privileges. Keep its schema and
execution privileges limited to the SDK runtime role. Reserve schema ownership,
DDL, migration ledger changes, and direct receipt maintenance for deployment
roles. The agent namespace requires no sequences or receipt deletion grants.

Use the runtime role on the writable primary for both SDKs. The SDK scopes agent
records by product, environment, and issuer. The tables above are a trusted
backend boundary. Any process with the same database credentials can act with
those database privileges. Keep the credentials out of workers and clients that
operate outside that boundary.

## Revocation and receipts

A local cutoff and its command receipt commit together. A credential cutoff
retires the slot. Rotation adds a new slot and retires the previous one.
Disabling a logical agent blocks its slots. Provider cleanup updates a separate
state and does not reopen a retired slot.

Keep receipts and retired mappings available for retries. Each provider issuer
and subject can appear in only one credential mapping in this database,
including retired rows. Issuer deactivation uses the original organization
binding, and an ambiguous upstream dispatch is recorded for readback. Use the
SDK's authorized status and cleanup methods for normal operation.

The slot stores provider and workload references. Authentication state stores
digests of the challenge, assertion, execution binding, and opaque handle.
Private keys and raw provider tokens stay out of database rows.
