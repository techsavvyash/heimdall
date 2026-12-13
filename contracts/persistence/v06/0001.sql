-- Stage the v0.6 contract gate in a deployment-owned transaction.
-- The runner verifies these bytes and inserts its pinned checksum in the same transaction.
SELECT pg_catalog.pg_advisory_xact_lock(74162401);

CREATE SCHEMA heimdall_v06;
REVOKE ALL ON SCHEMA heimdall_v06 FROM PUBLIC;

CREATE TABLE heimdall_v06.schema_metadata (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    database_version integer NOT NULL CHECK (database_version = 1),
    state text NOT NULL CHECK (state IN ('staged', 'ready')),
    reader_version integer NOT NULL CHECK (reader_version = 6),
    writer_version integer NOT NULL CHECK (writer_version = 6)
);
CREATE TABLE heimdall_v06.migrations (
    version integer PRIMARY KEY CHECK (version = 1),
    checksum text NOT NULL CHECK (checksum ~ '^[a-f0-9]{64}$')
);

-- Exact historical checksums from the v0.5.0 release, independently of any
-- ranges advertised by the live database.
CREATE FUNCTION heimdall_v06.source_history_matches() RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
    SELECT NOT EXISTS (
        SELECT version, checksum FROM (VALUES
            (1, 'f71db3eece51c3230c27c89a4e154bda18e15de3276b2e7eb0001a3e38c79cc4'),
            (2, 'f7e859c78a6d099ad4a4d35c96e553ba10a53e3ae7e23440237c769efcd50722'),
            (3, '15da3b2fa8a64b285516dc554a9c1cb7268fec5427046722ab9854cc0710e492'),
            (4, '28a4d5070ee8b1ba0c68639838201a13082207ce144fd0f921d48320660675f9'),
            (5, 'b6f5f89911249318a85da849686db43d99db10e8c80d87c60ca67cd1091bb072')
        ) baseline(version, checksum)
        EXCEPT SELECT version, checksum FROM heimdall.migrations WHERE version <= 5
    );
$$;
REVOKE ALL ON FUNCTION heimdall_v06.source_history_matches() FROM PUBLIC;

DO $$
BEGIN
    IF pg_is_in_recovery() OR current_setting('transaction_read_only') <> 'off'
       OR NOT heimdall_v06.source_history_matches()
       OR (SELECT count(*) FROM heimdall.migrations) <> 5
       OR NOT EXISTS (
           SELECT 1 FROM heimdall.schema_metadata
           WHERE singleton AND state = 'ready' AND database_version = 5
             AND reader_min = 5 AND reader_max = 5 AND writer_min = 5 AND writer_max = 5
       ) THEN
        RAISE EXCEPTION 'v0.6 staging requires the pinned v0.5 baseline' USING ERRCODE = '55000';
    END IF;
END;
$$;

INSERT INTO heimdall_v06.schema_metadata (database_version, state, reader_version, writer_version)
VALUES (1, 'staged', 6, 6);

-- Read and write paths must both pass this gate. The expected checksum and
-- protocol versions come from the SDK, never from database metadata.
CREATE FUNCTION heimdall_v06.ready(expected_checksum text, reader_protocol integer, writer_protocol integer)
RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
    SELECT NOT pg_is_in_recovery()
       AND current_setting('transaction_read_only') = 'off'
       AND reader_protocol IS NOT DISTINCT FROM 6 AND writer_protocol IS NOT DISTINCT FROM 6
       AND EXISTS (
           SELECT 1 FROM heimdall_v06.schema_metadata
           WHERE singleton AND state = 'ready' AND database_version = 1
             AND reader_version = reader_protocol AND writer_version = writer_protocol
       )
       AND EXISTS (
           SELECT 1 FROM heimdall_v06.migrations WHERE version = 1 AND checksum = expected_checksum
       )
       AND heimdall_v06.source_history_matches()
       AND (SELECT count(*) FROM heimdall.migrations) = 6
       AND EXISTS (
           SELECT 1 FROM heimdall.migrations WHERE version = 6 AND checksum = expected_checksum
       )
       AND EXISTS (
           SELECT 1 FROM heimdall.schema_metadata
           WHERE singleton AND state = 'ready' AND database_version = 6
             AND reader_min = 6 AND reader_max = 6 AND writer_min = 6 AND writer_max = 6
       );
$$;
REVOKE ALL ON FUNCTION heimdall_v06.ready(text, integer, integer) FROM PUBLIC;
