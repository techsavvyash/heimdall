-- Apply in a deployment-owned transaction after the managed generation cutover.
SELECT pg_catalog.pg_advisory_xact_lock(74162405);

CREATE SCHEMA heimdall_resources;
REVOKE ALL ON SCHEMA heimdall_resources FROM PUBLIC;

CREATE TABLE heimdall_resources.schema_metadata (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    reader_version integer NOT NULL CHECK (reader_version = 1),
    writer_version integer NOT NULL CHECK (writer_version = 1)
);
INSERT INTO heimdall_resources.schema_metadata (reader_version, writer_version) VALUES (1, 1);

CREATE TABLE heimdall_resources.incarnations (
    product_id text NOT NULL,
    environment text NOT NULL,
    workspace_id text NOT NULL,
    resource_type text NOT NULL CHECK (resource_type ~ '^[a-z][a-z0-9_]{0,47}$'),
    resource_id text NOT NULL CHECK (resource_id ~ '^[A-Za-z0-9_-]{1,128}$'),
    incarnation text NOT NULL CHECK (incarnation ~ '^[A-Za-z0-9_-]{1,128}$'),
    pin text NOT NULL CHECK (pin ~ '^[a-f0-9]{64}$'),
    creator text CHECK (creator ~ '^user:[A-Za-z0-9_-]+$' AND octet_length(creator) <= 32768),
    retired boolean NOT NULL DEFAULT false,
    PRIMARY KEY (product_id, environment, workspace_id, resource_type, resource_id, incarnation),
    UNIQUE (product_id, environment, workspace_id, resource_type, incarnation),
    FOREIGN KEY (product_id, environment, workspace_id)
        REFERENCES heimdall_managed.workspaces (product_id, environment, workspace_id) ON DELETE RESTRICT
);

-- This table is restrictive metadata. A matching row never proves an OpenFGA edge.
CREATE TABLE heimdall_resources.assignments (
    product_id text NOT NULL,
    environment text NOT NULL,
    workspace_id text NOT NULL,
    resource_type text NOT NULL,
    resource_id text NOT NULL,
    incarnation text NOT NULL,
    relation text NOT NULL CHECK (relation ~ '^[a-z][a-z0-9_]{0,63}$'),
    edge_subject text NOT NULL CHECK (octet_length(edge_subject) <= 160),
    expires_at bigint CHECK (expires_at BETWEEN 0 AND 9007199254740991),
    PRIMARY KEY (product_id, environment, workspace_id, resource_type, resource_id, incarnation, relation, edge_subject),
    FOREIGN KEY (product_id, environment, workspace_id, resource_type, resource_id, incarnation)
        REFERENCES heimdall_resources.incarnations
        (product_id, environment, workspace_id, resource_type, resource_id, incarnation) ON DELETE RESTRICT
);

CREATE TABLE heimdall_resources.operations (
    product_id text NOT NULL,
    environment text NOT NULL,
    workspace_id text NOT NULL,
    operation_id text NOT NULL CHECK (operation_id ~ '^[a-f0-9]{64}$'),
    request_digest text NOT NULL CHECK (request_digest ~ '^[a-f0-9]{64}$'),
    gate_revision bigint NOT NULL CHECK (gate_revision > 0),
    state text NOT NULL CHECK (state IN ('dispatching', 'confirmed', 'completed')),
    command jsonb NOT NULL CHECK (jsonb_typeof(command) = 'object' AND octet_length(command::text) <= 131072),
    recovery_digest text CHECK (recovery_digest ~ '^[a-f0-9]{64}$'),
    CHECK (state <> 'dispatching' OR recovery_digest IS NULL),
    PRIMARY KEY (product_id, environment, operation_id),
    FOREIGN KEY (product_id, environment, workspace_id)
        REFERENCES heimdall_managed.workspaces (product_id, environment, workspace_id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX one_unfinished_resource_operation
    ON heimdall_resources.operations (product_id, environment, workspace_id) WHERE state <> 'completed';

CREATE FUNCTION heimdall_resources.ready() RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
    SELECT NOT pg_is_in_recovery()
      AND current_setting('transaction_read_only') = 'off'
      AND current_setting('session_replication_role') IN ('origin', 'local')
      AND EXISTS (SELECT 1 FROM heimdall_resources.schema_metadata
                  WHERE singleton AND reader_version = 1 AND writer_version = 1)
      AND EXISTS (SELECT 1 FROM heimdall_managed.schema_metadata
                  WHERE singleton AND state = 'ready' AND database_version = 4
                  AND reader_min = 6 AND reader_max = 6 AND writer_min = 6 AND writer_max = 6)
$$;

CREATE FUNCTION heimdall_resources.reserve(
    product text, env text, workspace text, revision bigint,
    operation text, digest text, payload jsonb
) RETURNS TABLE (claimed boolean, receipt jsonb)
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
    previous heimdall_resources.operations%ROWTYPE;
    current_revision bigint;
    principal record;
BEGIN
    IF NOT heimdall_resources.ready() THEN
        RAISE EXCEPTION 'resource storage unavailable' USING ERRCODE = '55000';
    END IF;
    -- Also serialize replays with changes to the workspace in the same key scope.
    PERFORM pg_advisory_xact_lock(hashtextextended('heimdall.resource|' || product || '|' || env || '|' || operation, 0));
    SELECT * INTO previous FROM heimdall_resources.operations
        WHERE (product_id, environment, operation_id) = (product, env, operation);
    IF FOUND THEN
        IF previous.request_digest <> digest THEN
            RAISE EXCEPTION 'resource request conflicts' USING ERRCODE = '23505';
        END IF;
        RETURN QUERY SELECT false, to_jsonb(previous) || jsonb_build_object('gate_revision', previous.gate_revision::text);
        RETURN;
    END IF;
    SELECT w.revision INTO current_revision FROM heimdall_managed.workspaces w
        WHERE (w.product_id, w.environment, w.workspace_id) = (product, env, workspace)
          AND w.lifecycle = 'active' AND NOT w.mutation_blocked
        FOR UPDATE;
    IF NOT FOUND OR EXISTS (
        SELECT 1 FROM heimdall_managed.operations w
        WHERE (w.product_id, w.environment, w.workspace_id) = (product, env, workspace)
          AND w.state NOT IN ('completed', 'cancelled')
    ) THEN
        RAISE EXCEPTION 'workspace mutation gate unavailable' USING ERRCODE = '55000';
    END IF;
    IF current_revision <> revision THEN
        RAISE EXCEPTION 'workspace revision changed' USING ERRCODE = '23505';
    END IF;
    IF payload->>'kind' = 'initialize' AND EXISTS (
        SELECT 1 FROM heimdall_resources.incarnations i
        WHERE (i.product_id,i.environment,i.workspace_id,i.resource_type,i.incarnation)
            = (product,env,workspace,payload->'resource'->>'type',payload->'resource'->>'incarnation')
    ) THEN
        RAISE EXCEPTION 'resource incarnation already recorded' USING ERRCODE = '23505';
    END IF;

    -- Membership and directory admission share this identity lock. Activity can
    -- change independently of the workspace row, so verify both lifetime stamps
    -- at the gate transition. The SDK checks current OpenFGA membership first.
    FOR principal IN
        SELECT DISTINCT sha256(convert_to(identity, 'UTF8')) AS hash, generation::bigint AS generation
        FROM (VALUES (payload->>'actor', payload->>'actorGeneration'), (payload->>'target', payload->>'targetGeneration')) p(identity,generation)
        WHERE identity IS NOT NULL
        ORDER BY 1,2
    LOOP
        PERFORM pg_advisory_xact_lock(('x' || substr(encode(sha256(convert_to(
            'heimdall.identity.v1|' || product || '|' || env || '|' || encode(principal.hash, 'hex'),
            'UTF8')), 'hex'), 1, 16))::bit(64)::bigint);
        IF NOT EXISTS (
            SELECT 1 FROM heimdall_managed.membership_generations m
            WHERE (m.product_id,m.environment,m.workspace_id,m.identity_hash,m.generation)
                = (product,env,workspace,principal.hash,principal.generation)
              AND m.active
        ) OR EXISTS (
            SELECT 1 FROM heimdall.identity_denials n
            WHERE (n.product_id,n.environment,n.identity_hash) = (product,env,principal.hash)
        ) THEN
            RAISE EXCEPTION 'resource membership changed' USING ERRCODE = '23505';
        END IF;
    END LOOP;

    UPDATE heimdall_managed.workspaces SET mutation_blocked = true
        WHERE (product_id, environment, workspace_id) = (product, env, workspace)
        RETURNING workspaces.revision INTO current_revision;
    INSERT INTO heimdall_resources.operations
        (product_id,environment,workspace_id,operation_id,request_digest,gate_revision,state,command)
        VALUES (product,env,workspace,operation,digest,current_revision,'dispatching',payload)
        RETURNING * INTO previous;
    RETURN QUERY SELECT true, to_jsonb(previous) || jsonb_build_object('gate_revision', previous.gate_revision::text);
END;
$$;

CREATE FUNCTION heimdall_resources.lock_gate(
    product text, env text, workspace text, gate_stamp bigint
) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
    IF NOT heimdall_resources.ready() THEN
        RAISE EXCEPTION 'resource storage unavailable' USING ERRCODE = '55000';
    END IF;
    PERFORM 1 FROM heimdall_managed.workspaces w
        WHERE (w.product_id,w.environment,w.workspace_id) = (product,env,workspace)
          AND w.mutation_blocked
          AND ((w.lifecycle = 'active' AND w.revision = gate_stamp)
               OR (w.lifecycle = 'suspended' AND w.revision > gate_stamp))
        FOR UPDATE;
    -- Authorized suspension can advance the revision while preserving the held gate.
    IF NOT FOUND OR EXISTS (
        SELECT 1 FROM heimdall_managed.operations w
        WHERE (w.product_id,w.environment,w.workspace_id) = (product,env,workspace)
          AND w.state NOT IN ('completed','cancelled')
    ) THEN
        RAISE EXCEPTION 'workspace gate ownership unavailable' USING ERRCODE = '55000';
    END IF;
END;
$$;

CREATE FUNCTION heimdall_resources.confirm(
    product text, env text, workspace text, revision bigint, operation text, proof text
) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
    PERFORM heimdall_resources.lock_gate(product,env,workspace,revision);
    UPDATE heimdall_resources.operations
        SET state = 'confirmed', recovery_digest = coalesce(proof,recovery_digest)
        WHERE (product_id,environment,workspace_id,operation_id,gate_revision) = (product,env,workspace,operation,revision)
          AND state IN ('dispatching','confirmed');
    IF NOT FOUND THEN
        RAISE EXCEPTION 'resource confirmation unavailable' USING ERRCODE = '55000';
    END IF;
END;
$$;

CREATE FUNCTION heimdall_resources.complete(
    product text, env text, workspace text, revision bigint, operation text
) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
    payload jsonb;
    resource jsonb;
    selected_type text;
    selected_id text;
    incarnation_id text;
    effect text;
BEGIN
    PERFORM heimdall_resources.lock_gate(product,env,workspace,revision);
    SELECT command INTO payload FROM heimdall_resources.operations
        WHERE (product_id,environment,workspace_id,operation_id,gate_revision) = (product,env,workspace,operation,revision)
          AND state = 'confirmed' FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'resource receipt unavailable' USING ERRCODE = '55000';
    END IF;
    resource := payload->'resource';
    selected_type := resource->>'type';
    selected_id := resource->>'id';
    incarnation_id := resource->>'incarnation';
    effect := payload->>'kind';
    IF effect = 'initialize' THEN
        INSERT INTO heimdall_resources.incarnations
            (product_id,environment,workspace_id,resource_type,resource_id,incarnation,pin,creator)
            VALUES (product,env,workspace,selected_type,selected_id,incarnation_id,payload->>'pin',
                CASE WHEN payload->>'creatorRelation' IS NOT NULL THEN payload->>'actor' END);
    ELSIF effect IN ('grant','revoke','retire') THEN
        PERFORM 1 FROM heimdall_resources.incarnations AS i
            WHERE (i.product_id,i.environment,i.workspace_id,i.resource_type,i.resource_id,i.incarnation)
                 = (product,env,workspace,selected_type,selected_id,incarnation_id)
              AND i.pin = payload->>'pin' AND NOT i.retired
            FOR UPDATE;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'resource incarnation unavailable' USING ERRCODE = '55000';
        END IF;
    ELSE
        RAISE EXCEPTION 'resource effect unavailable' USING ERRCODE = '55000';
    END IF;
    IF effect IN ('initialize','grant') AND payload->>'edgeSubject' IS NOT NULL THEN
        INSERT INTO heimdall_resources.assignments AS a
            (product_id,environment,workspace_id,resource_type,resource_id,incarnation,relation,edge_subject,expires_at)
            VALUES (product,env,workspace,selected_type,selected_id,incarnation_id,
                    payload->>'relation',payload->>'edgeSubject',(payload->>'expiresAt')::bigint)
        ON CONFLICT ON CONSTRAINT assignments_pkey DO UPDATE SET expires_at=excluded.expires_at;
    ELSIF effect = 'revoke' THEN
        DELETE FROM heimdall_resources.assignments AS a
            WHERE (a.product_id,a.environment,a.workspace_id,a.resource_type,a.resource_id,a.incarnation,a.relation,a.edge_subject)
                 = (product,env,workspace,selected_type,selected_id,incarnation_id,payload->>'relation',payload->>'edgeSubject');
    ELSIF effect = 'retire' THEN
        UPDATE heimdall_resources.incarnations AS i SET retired = true
            WHERE (i.product_id,i.environment,i.workspace_id,i.resource_type,i.resource_id,i.incarnation)
                = (product,env,workspace,selected_type,selected_id,incarnation_id);
    END IF;
    UPDATE heimdall_resources.operations SET state = 'completed'
        WHERE (product_id,environment,operation_id) = (product,env,operation);
    UPDATE heimdall_managed.workspaces SET mutation_blocked = false
        WHERE (product_id,environment,workspace_id) = (product,env,workspace);
END;
$$;

REVOKE ALL ON ALL TABLES IN SCHEMA heimdall_resources FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA heimdall_resources FROM PUBLIC;
