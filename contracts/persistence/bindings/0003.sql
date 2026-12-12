-- The immutable cutoff receipt is the work intent. A matching family cannot
-- rotate after its cutoff, so its retained session envelope needs no copy.
CREATE TABLE heimdall_bindings.refresh_cleanup (
    scope bytea NOT NULL,
    family_id text NOT NULL,
    attempted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    outcome text CHECK (outcome IN ('confirmed','unknown')),
    PRIMARY KEY (scope,family_id),
    FOREIGN KEY (scope,family_id) REFERENCES heimdall_bindings.session_records
);

-- Capture a returned rotation before any further provider reads or admission
-- checks. A revoked family can never adopt this successor as live evidence.
CREATE TABLE heimdall_bindings.refresh_successors (
    scope bytea NOT NULL,
    family_id text NOT NULL,
    envelope text NOT NULL CHECK (octet_length(envelope) BETWEEN 1 AND 1400000),
    digest text NOT NULL CHECK (digest ~ '^[0-9a-f]{64}$'),
    PRIMARY KEY (scope,family_id),
    UNIQUE (scope,digest),
    FOREIGN KEY (scope,family_id) REFERENCES heimdall_bindings.session_records
);

CREATE FUNCTION heimdall_bindings.clear_refresh_successor()
RETURNS trigger LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog AS $$
BEGIN
    DELETE FROM heimdall_bindings.refresh_successors WHERE scope=NEW.scope AND family_id=NEW.family_id;
    RETURN NULL;
END
$$;

CREATE TRIGGER clear_refresh_successor AFTER UPDATE OF envelope ON heimdall_bindings.session_records
    FOR EACH ROW EXECUTE FUNCTION heimdall_bindings.clear_refresh_successor();

CREATE FUNCTION heimdall_bindings.capture_refresh_successor(q jsonb)
RETURNS boolean LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog AS $$
DECLARE
    ns bytea := sha256(convert_to(jsonb_build_array(q->>'productId',q->>'environment',q->>'issuer')::text,'UTF8'));
    id text := q->>'familyId';
    successor text := q->>'digest';
BEGIN
    IF current_setting('transaction_isolation') <> 'read committed'
        OR current_setting('transaction_read_only') <> 'off' OR pg_is_in_recovery()
        OR (q->>'version') IS DISTINCT FROM '1' THEN RETURN false; END IF;

    PERFORM 1 FROM heimdall_bindings.families f JOIN heimdall_bindings.session_records s USING (scope,family_id)
        WHERE f.scope=ns AND f.family_id=id AND f.kind='human'
            AND f.audience=q->>'audience' AND f.client_id=q->>'clientId'
            AND f.revision=(q->>'revision')::bigint AND f.refresh_attempt=q->>'attempt'
            AND f.refresh_digest=q->>'predecessor' AND f.refresh_digest<>successor FOR UPDATE OF f;
    IF NOT FOUND THEN RETURN false; END IF;
    IF EXISTS (SELECT 1 FROM heimdall_bindings.families WHERE scope=ns AND refresh_digest=successor)
        OR EXISTS (SELECT 1 FROM heimdall_bindings.proofs WHERE scope=ns AND digest=successor)
        THEN RETURN false; END IF;

    INSERT INTO heimdall_bindings.refresh_successors(scope,family_id,envelope,digest)
        VALUES(ns,id,q->>'envelope',successor) ON CONFLICT (scope,family_id) DO NOTHING;
    IF FOUND THEN
        -- A late response can establish the exact credential after a worker
        -- could resolve only the predecessor. The local cutoff stays in force.
        UPDATE heimdall_bindings.refresh_cleanup SET outcome=NULL
            WHERE scope=ns AND family_id=id AND outcome='unknown';
        RETURN true;
    END IF;
    RETURN EXISTS (SELECT 1 FROM heimdall_bindings.refresh_successors
        WHERE scope=ns AND family_id=id AND digest=successor);
END
$$;

CREATE INDEX refresh_cleanup_client_families ON heimdall_bindings.families(scope,audience,client_id,epoch,family_id)
    WHERE kind='human' AND refresh_digest IS NOT NULL;

CREATE FUNCTION heimdall_bindings.refresh_cleanup_matches(
    f heimdall_bindings.families, a heimdall_bindings.receipts)
RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
    SELECT a.scope=f.scope AND a.action='revoke' AND a.revision>f.epoch AND (
        (a.target_type='product' AND a.target_id='*') OR
        (a.target_type='client' AND a.target_id=f.client_id) OR
        (a.target_type='family' AND a.target_id=f.family_id) OR
        (a.target_type='human' AND a.target_id=encode(sha256(convert_to(f.principal,'UTF8')),'hex'))
    )
$$;

CREATE FUNCTION heimdall_bindings.read_refresh_cleanup(q jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path = pg_catalog AS $$
DECLARE
    ns bytea := sha256(convert_to(jsonb_build_array(q->>'productId',q->>'environment',q->>'issuer')::text,'UTF8'));
    operation text := q->>'operationId';
    cutoff heimdall_bindings.receipts;
    jobs jsonb;
    uncertain boolean;
    waiting boolean;
    now_ms bigint := floor(extract(epoch FROM statement_timestamp())*1000)::bigint;
BEGIN
    IF current_setting('transaction_isolation') <> 'read committed'
        OR current_setting('transaction_read_only') <> 'off' OR pg_is_in_recovery()
        OR (q->>'version') IS DISTINCT FROM '1'
        OR jsonb_typeof(q->'clientIds') IS DISTINCT FROM 'array' THEN RETURN NULL; END IF;

    IF jsonb_array_length(q->'clientIds')=0 AND NOT (
        has_function_privilege('heimdall_bindings.capture_refresh_successor(jsonb)','EXECUTE') AND
        has_function_privilege('heimdall_bindings.record_refresh_cleanup(jsonb)','EXECUTE') AND
        has_table_privilege('heimdall_bindings.refresh_successors','SELECT') AND
        has_table_privilege('heimdall_bindings.refresh_successors','INSERT') AND
        has_table_privilege('heimdall_bindings.refresh_successors','DELETE') AND
        has_table_privilege('heimdall_bindings.refresh_cleanup','SELECT') AND
        has_table_privilege('heimdall_bindings.refresh_cleanup','INSERT') AND
        has_table_privilege('heimdall_bindings.refresh_cleanup','UPDATE')
    ) THEN RETURN NULL; END IF;

    IF operation IS NOT NULL THEN
        SELECT * INTO cutoff FROM heimdall_bindings.receipts a
          WHERE a.scope=ns AND a.operation_id=operation AND a.action='revoke';
        IF NOT FOUND THEN RETURN NULL; END IF;
    END IF;

    WITH cohort AS NOT MATERIALIZED (
        SELECT f.family_id,f.client_id,f.principal,f.revision,f.refresh_deadline,
            coalesce(t.envelope,s.envelope) AS envelope, coalesce(t.digest,f.refresh_digest) AS digest,
            t.digest IS NOT NULL AS successor, c.attempted_at, c.outcome
        FROM heimdall_bindings.families f
        JOIN heimdall_bindings.session_records s USING (scope,family_id)
        LEFT JOIN heimdall_bindings.refresh_cleanup c USING (scope,family_id)
        LEFT JOIN heimdall_bindings.refresh_successors t USING (scope,family_id)
        WHERE f.scope=ns AND f.audience=q->>'audience' AND f.kind='human' AND f.refresh_digest IS NOT NULL
            AND (operation IS NOT NULL OR (q->'clientIds') ? f.client_id)
            AND (CASE WHEN operation IS NOT NULL THEN heimdall_bindings.refresh_cleanup_matches(f,cutoff)
                 ELSE NOT heimdall_bindings.current_binding(ns,f.epoch,f.client_id,f.kind,f.principal,f.family_id,NULL,NULL) END)
    ), batch AS (
        SELECT * FROM cohort WHERE outcome IS NULL AND (q->'clientIds') ? client_id
            AND (successor OR refresh_deadline IS NULL OR refresh_deadline<=now_ms)
        ORDER BY attempted_at NULLS FIRST,family_id LIMIT 9
    )
    SELECT (SELECT coalesce(jsonb_agg(jsonb_build_object(
        'familyId', family_id,'clientId',client_id,'principal',principal,'revision',revision,'digest',digest,
        'envelope',envelope,'successor',successor,'uncertain',refresh_deadline IS NOT NULL AND NOT successor
    ) ORDER BY attempted_at NULLS FIRST,family_id),'[]'::jsonb) FROM batch),
        EXISTS (SELECT 1 FROM cohort WHERE outcome='unknown'),
        EXISTS (SELECT 1 FROM cohort WHERE outcome IS NULL
            AND (NOT ((q->'clientIds') ? client_id) OR (NOT successor AND refresh_deadline>now_ms)))
        INTO jobs,uncertain,waiting;
    RETURN jsonb_build_object('jobs',jobs,'unknown',uncertain,'waiting',waiting);
END
$$;

CREATE FUNCTION heimdall_bindings.record_refresh_cleanup(q jsonb)
RETURNS boolean LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog AS $$
DECLARE
    ns bytea := sha256(convert_to(jsonb_build_array(q->>'productId',q->>'environment',q->>'issuer')::text,'UTF8'));
    id text := q->>'familyId';
    result text := q->>'outcome';
    parked heimdall_bindings.families;
    latest text;
BEGIN
    IF current_setting('transaction_isolation') <> 'read committed'
        OR current_setting('transaction_read_only') <> 'off' OR pg_is_in_recovery()
        OR (q->>'version') IS DISTINCT FROM '1'
        OR (result IS NOT NULL AND result NOT IN ('confirmed','unknown')) THEN RETURN false; END IF;

    SELECT f.* INTO parked FROM heimdall_bindings.families f JOIN heimdall_bindings.session_records s USING (scope,family_id)
      WHERE f.scope=ns AND f.family_id=id AND f.kind='human'
        AND f.audience=q->>'audience' AND f.client_id=q->>'clientId'
        AND f.revision=(q->>'revision')::bigint AND f.refresh_digest IS NOT NULL
        AND NOT heimdall_bindings.current_binding(ns,f.epoch,f.client_id,f.kind,f.principal,f.family_id,NULL,NULL)
      FOR SHARE OF f;
    IF NOT FOUND THEN RETURN false; END IF;

    SELECT digest INTO latest FROM heimdall_bindings.refresh_successors WHERE scope=ns AND family_id=id;
    IF coalesce(latest,parked.refresh_digest) IS DISTINCT FROM (q->>'digest')
       OR (result='confirmed' AND latest IS NULL AND parked.refresh_attempt IS NOT NULL)
       OR (result='unknown' AND (latest IS NOT NULL OR parked.refresh_attempt IS NULL))
       THEN RETURN false; END IF;

    INSERT INTO heimdall_bindings.refresh_cleanup AS c(scope,family_id,outcome) VALUES(ns,id,result)
      ON CONFLICT (scope,family_id) DO UPDATE SET
        outcome=coalesce(c.outcome,excluded.outcome),attempted_at=greatest(c.attempted_at,excluded.attempted_at);
    IF result='confirmed' AND latest IS NOT NULL THEN
        DELETE FROM heimdall_bindings.refresh_successors WHERE scope=ns AND family_id=id;
    END IF;
    RETURN true;
END
$$;

REVOKE ALL ON FUNCTION heimdall_bindings.refresh_cleanup_matches(heimdall_bindings.families,heimdall_bindings.receipts),
  heimdall_bindings.read_refresh_cleanup(jsonb),heimdall_bindings.record_refresh_cleanup(jsonb),
  heimdall_bindings.capture_refresh_successor(jsonb),heimdall_bindings.clear_refresh_successor() FROM PUBLIC;
