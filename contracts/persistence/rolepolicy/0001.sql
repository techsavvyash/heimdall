-- Apply in a deployment-owned transaction after draining incompatible writers.
-- Requires managed persistence 0001 through 0004 with the version 6 runtime.
SELECT pg_catalog.pg_advisory_xact_lock(74162486);

CREATE SCHEMA heimdall_rolepolicy;
REVOKE ALL ON SCHEMA heimdall_rolepolicy FROM PUBLIC;

CREATE TABLE heimdall_rolepolicy.schema_metadata (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    reader_version integer NOT NULL CHECK (reader_version = 1),
    writer_version integer NOT NULL CHECK (writer_version = 1)
);
INSERT INTO heimdall_rolepolicy.schema_metadata (reader_version, writer_version) VALUES (1, 1);

CREATE TABLE heimdall_rolepolicy.policies (
    product_id text NOT NULL,
    environment text NOT NULL,
    workspace_id text NOT NULL,
    binding jsonb NOT NULL CHECK (jsonb_typeof(binding) = 'object'),
    revision bigint NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
    body jsonb NOT NULL CHECK (
        jsonb_typeof(body) = 'object' AND octet_length(body::text) <= 1048576
        AND body->'revision' IS NOT DISTINCT FROM to_jsonb(revision)
    ),
    PRIMARY KEY (product_id, environment, workspace_id),
    FOREIGN KEY (product_id, environment, workspace_id)
        REFERENCES heimdall_managed.workspaces (product_id, environment, workspace_id) ON DELETE RESTRICT
);

CREATE TABLE heimdall_rolepolicy.operations (
    product_id text NOT NULL,
    environment text NOT NULL,
    workspace_id text NOT NULL,
    operation_id text NOT NULL CHECK (operation_id ~ '^[a-f0-9]{64}$'),
    body jsonb NOT NULL CHECK (
        jsonb_typeof(body) = 'object' AND octet_length(body::text) <= 1048576
        AND body->>'id' IS NOT DISTINCT FROM operation_id
    ),
    receipt jsonb CHECK (
        receipt IS NULL OR (
            jsonb_typeof(receipt) = 'object'
            AND receipt->>'operationId' IS NOT DISTINCT FROM operation_id
            AND COALESCE(receipt->>'status' IN ('confirmed', 'failed'), false)
        )
    ),
    PRIMARY KEY (product_id, environment, workspace_id, operation_id),
    FOREIGN KEY (product_id, environment, workspace_id)
        REFERENCES heimdall_managed.workspaces (product_id, environment, workspace_id) ON DELETE RESTRICT
);

CREATE UNIQUE INDEX rolepolicy_one_unfinished ON heimdall_rolepolicy.operations
    (product_id, environment, workspace_id) WHERE receipt IS NULL;

CREATE FUNCTION heimdall_rolepolicy.guard_workspace() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
    IF OLD.mutation_blocked AND NOT NEW.mutation_blocked AND EXISTS (
        SELECT 1 FROM heimdall_rolepolicy.operations o
        WHERE (o.product_id, o.environment, o.workspace_id) = (OLD.product_id, OLD.environment, OLD.workspace_id)
          AND o.receipt IS NULL
    ) THEN
        RAISE EXCEPTION 'unfinished workspace role mutation' USING ERRCODE = '55000';
    END IF;
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION heimdall_rolepolicy.guard_workspace() FROM PUBLIC;
CREATE TRIGGER rolepolicy_workspace_guard BEFORE UPDATE ON heimdall_managed.workspaces
    FOR EACH ROW EXECUTE FUNCTION heimdall_rolepolicy.guard_workspace();

CREATE FUNCTION heimdall_rolepolicy.guard_operation() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
    IF (NEW.product_id, NEW.environment, NEW.workspace_id, NEW.operation_id, NEW.body)
        IS DISTINCT FROM (OLD.product_id, OLD.environment, OLD.workspace_id, OLD.operation_id, OLD.body)
       OR OLD.receipt IS NOT NULL OR NEW.receipt IS NULL THEN
        RAISE EXCEPTION 'immutable workspace role operation' USING ERRCODE = '55000';
    END IF;
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION heimdall_rolepolicy.guard_operation() FROM PUBLIC;
CREATE TRIGGER rolepolicy_operation_guard BEFORE UPDATE ON heimdall_rolepolicy.operations
    FOR EACH ROW EXECUTE FUNCTION heimdall_rolepolicy.guard_operation();

REVOKE ALL ON ALL TABLES IN SCHEMA heimdall_rolepolicy FROM PUBLIC;
