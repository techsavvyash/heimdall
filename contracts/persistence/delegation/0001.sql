-- Apply offline in a deployment-owned transaction before enabling these paths.
-- Grant the SDK role schema usage, table select, record insert/update and receipt insert.
SELECT pg_catalog.pg_advisory_xact_lock(74162403);

CREATE SCHEMA heimdall_delegation;
REVOKE ALL ON SCHEMA heimdall_delegation FROM PUBLIC;

CREATE TABLE heimdall_delegation.schema_metadata (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    reader_version integer NOT NULL CHECK (reader_version = 1),
    writer_version integer NOT NULL CHECK (writer_version = 1)
);
INSERT INTO heimdall_delegation.schema_metadata (reader_version, writer_version) VALUES (1, 1);

CREATE TABLE heimdall_delegation.records (
    product_id text NOT NULL CHECK (product_id ~ '^[A-Za-z0-9_-]{1,64}$'),
    environment text NOT NULL CHECK (environment ~ '^[A-Za-z0-9_-]{1,64}$'),
    workspace_id text NOT NULL CHECK (workspace_id ~ '^[A-Za-z0-9_-]{1,128}$'),
    kind text NOT NULL CHECK (kind IN ('grant', 'instruction', 'execution')),
    id text NOT NULL CHECK (id ~ '^[A-Za-z0-9_-]{1,128}$'),
    revision bigint NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
    body jsonb NOT NULL CHECK (jsonb_typeof(body) = 'object' AND octet_length(body::text) <= 65536),
    PRIMARY KEY (product_id, environment, workspace_id, kind, id),
    CHECK (
        body->'formatVersion' IS NOT DISTINCT FROM '1'::jsonb
        AND body->'revision' IS NOT DISTINCT FROM to_jsonb(revision)
        AND body->'kind' IS NOT DISTINCT FROM to_jsonb(kind)
        AND body->'id' IS NOT DISTINCT FROM to_jsonb(id)
    ),
    CHECK (kind = 'grant' OR revision = 1)
);

CREATE TABLE heimdall_delegation.operation_receipts (
    product_id text NOT NULL,
    environment text NOT NULL,
    workspace_id text NOT NULL,
    operation_id text NOT NULL CHECK (operation_id ~ '^[A-Za-z0-9_-]{1,128}$'),
    digest text NOT NULL CHECK (digest ~ '^[a-f0-9]{64}$'),
    kind text NOT NULL,
    id text NOT NULL,
    revision bigint NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
    PRIMARY KEY (product_id, environment, workspace_id, operation_id),
    FOREIGN KEY (product_id, environment, workspace_id, kind, id)
        REFERENCES heimdall_delegation.records (product_id, environment, workspace_id, kind, id)
);
