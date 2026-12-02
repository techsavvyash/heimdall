-- Install with managed runtime writers drained. The migration runner owns the
-- transaction, validates the previous ledger, and publishes protocol 3.
ALTER TABLE heimdall_managed.operations
    DROP CONSTRAINT operations_kind_check,
    ADD CONSTRAINT operations_kind_check CHECK (kind IN (
        'create_workspace', 'add_member', 'remove_member', 'assign_roles',
        'transfer_owner', 'grant_owner', 'revoke_owner', 'remove_owner', 'import_owner',
        'retire_workspace'
    ));
