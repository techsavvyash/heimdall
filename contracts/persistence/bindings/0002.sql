-- Runtime sessions use the same primary epoch and binding transitions as 0001.
-- Existing bindings without a sealed session record cannot enter this runtime.
CREATE TABLE heimdall_bindings.session_records (
    scope bytea NOT NULL,
    family_id text NOT NULL,
    envelope text NOT NULL CHECK (octet_length(envelope) BETWEEN 1 AND 1400000),
    authenticated_at bigint CHECK (authenticated_at > 0),
    last_activity bigint NOT NULL,
    last_seen bigint NOT NULL CHECK (last_seen <= last_activity),
    idle_ms bigint NOT NULL CHECK (idle_ms > 0),
    absolute_until bigint NOT NULL,
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    closed_at bigint,
    device_label text CHECK (octet_length(device_label) <= 256),
    PRIMARY KEY (scope,family_id),
    FOREIGN KEY (scope,family_id) REFERENCES heimdall_bindings.families
);
CREATE INDEX session_subject_order ON heimdall_bindings.families(scope,principal,issued_at,family_id)
    WHERE kind='human';
CREATE INDEX session_cutoff_receipts ON heimdall_bindings.receipts(scope,target_type,target_id,revision)
    WHERE action='revoke';

CREATE TABLE heimdall_bindings.session_workspace_activity (
    scope bytea NOT NULL,
    family_id text NOT NULL,
    workspace_id text NOT NULL,
    last_activity bigint NOT NULL,
    PRIMARY KEY (scope,family_id,workspace_id),
    FOREIGN KEY (scope,family_id) REFERENCES heimdall_bindings.session_records
);

-- Retain resolved revisions so a workspace cannot revive a session if a
-- tighter rule already expired it before being superseded. A resolver must
-- return the revision even for a configured rule with no overrides. When a
-- revision is missing, existing workspace evidence must be reauthenticated.
CREATE TABLE heimdall_bindings.session_workspace_rules (
    scope bytea NOT NULL REFERENCES heimdall_bindings.epochs,
    client_id text NOT NULL,
    workspace_id text NOT NULL,
    revision bigint NOT NULL CHECK (revision BETWEEN 0 AND 9007199254740991),
    authentication_age bigint CHECK (authentication_age > 0),
    idle_ms bigint CHECK (idle_ms > 0),
    effective_at bigint NOT NULL,
    observed_at timestamptz NOT NULL,
    revision_gap boolean NOT NULL,
    superseded_at bigint CHECK (superseded_at >= effective_at),
    PRIMARY KEY (scope,client_id,workspace_id,revision)
);
CREATE UNIQUE INDEX session_active_workspace_rule
    ON heimdall_bindings.session_workspace_rules(scope,client_id,workspace_id)
    WHERE superseded_at IS NULL;

CREATE TABLE heimdall_bindings.session_events (
    scope bytea NOT NULL REFERENCES heimdall_bindings.epochs,
    event_id uuid NOT NULL DEFAULT gen_random_uuid(),
    event_type text NOT NULL CHECK (event_type IN ('issue','refresh','list')),
    principal text NOT NULL,
    target text NOT NULL,
    client_id text,
    committed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (scope,event_id)
);

CREATE FUNCTION heimdall_bindings.session_event(ns bytea, action text, actor text, target text, client text)
RETURNS void LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog AS $$
BEGIN
    INSERT INTO heimdall_bindings.session_events(scope,event_type,principal,target,client_id)
      VALUES(ns,action,actor,target,client);
EXCEPTION WHEN OTHERS THEN
    RAISE EXCEPTION USING ERRCODE='HAUD1', MESSAGE='Session audit unavailable';
END
$$;

-- Called under the primary epoch lock. Returning false never advances activity.
CREATE FUNCTION heimdall_bindings.session_workspace_allowed(ns bytea, f heimdall_bindings.families,
    s heimdall_bindings.session_records, ws text, rule jsonb, now_ms bigint, decision_at timestamptz)
RETURNS boolean LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog AS $$
DECLARE
    prior heimdall_bindings.session_workspace_rules;
    rev bigint := (rule->>'revision')::bigint;
    age bigint := (rule->>'authenticationAgeMs')::bigint;
    idle_limit bigint := (rule->>'idleMs')::bigint;
    last_ms bigint;
BEGIN
    IF ws IS NULL THEN RETURN true; END IF;
    SELECT * INTO prior FROM heimdall_bindings.session_workspace_rules h
      WHERE h.scope=ns AND h.client_id=f.client_id AND h.workspace_id=ws AND h.superseded_at IS NULL;
    IF FOUND THEN
        IF rev IS NULL OR rev<prior.revision OR (rev=prior.revision AND
          (prior.authentication_age IS DISTINCT FROM age OR prior.idle_ms IS DISTINCT FROM idle_limit))
        THEN
            RAISE EXCEPTION USING ERRCODE='HSE01', MESSAGE='Session policy revision unavailable';
        END IF;
        IF rev>prior.revision THEN
            UPDATE heimdall_bindings.session_workspace_rules SET superseded_at=now_ms
              WHERE scope=ns AND client_id=f.client_id AND workspace_id=ws AND revision=prior.revision;
        END IF;
    END IF;
    IF prior.revision IS NULL OR rev>prior.revision THEN
        INSERT INTO heimdall_bindings.session_workspace_rules(scope,client_id,workspace_id,revision,
            authentication_age,idle_ms,effective_at,observed_at,revision_gap)
          VALUES(ns,f.client_id,ws,rev,age,idle_limit,now_ms,decision_at,
              rev>coalesce(prior.revision,0)+1);
    END IF;
    SELECT w.last_activity INTO last_ms FROM heimdall_bindings.session_workspace_activity w
      WHERE w.scope=ns AND w.family_id=f.family_id AND w.workspace_id=ws;
    RETURN NOT EXISTS (
        SELECT 1 FROM heimdall_bindings.session_workspace_rules h
          WHERE h.scope=ns AND h.client_id=f.client_id AND h.workspace_id=ws
            AND ((h.revision_gap AND s.recorded_at<h.observed_at)
                OR ((h.superseded_at IS NULL OR h.superseded_at>f.issued_at)
                    AND ((h.authentication_age IS NOT NULL AND
                        (s.authenticated_at IS NULL OR s.authenticated_at+h.authentication_age<=coalesce(h.superseded_at,now_ms)))
                    OR (last_ms IS NOT NULL AND h.idle_ms IS NOT NULL AND
                        last_ms+h.idle_ms<=coalesce(h.superseded_at,now_ms)))))
    );
END
$$;

CREATE FUNCTION heimdall_bindings.apply_session(r jsonb)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog AS $$
DECLARE
    op text := r->>'op';
    b jsonb := r->'binding';
    ns bytea := sha256(convert_to(jsonb_build_array(b->>'productId',b->>'environment',b->>'issuer')::text,'UTF8'));
    client text := b->>'clientId';
    ws text := r->>'workspaceId';
    now_ms bigint;
    decision_at timestamptz;
    actor text := r->>'actor';
    target text := r->>'target';
    selector text := r->>'selector';
    result jsonb;
    f heimdall_bindings.families;
    s heimdall_bindings.session_records;
    idle_limit bigint := (r->>'idleMs')::bigint;
    authenticated bigint := (r->>'authenticatedAt')::bigint;
    denied constant jsonb := '{"code":"unauthenticated"}';
    reauth constant jsonb := '{"code":"reauth_required"}';
    unavailable constant jsonb := '{"code":"unavailable"}';
BEGIN
    IF current_setting('transaction_isolation') <> 'read committed'
        OR current_setting('transaction_read_only') <> 'off' OR pg_is_in_recovery()
        OR (r->>'version') IS DISTINCT FROM '1'
        OR (b->>'version') IS DISTINCT FROM '1' THEN RETURN unavailable; END IF;
    IF coalesce(op,'')='' OR coalesce(b->>'audience','')='' OR coalesce(client,'')=''
       OR coalesce(b->>'productId','')='' OR coalesce(b->>'environment','')=''
       OR coalesce(b->>'issuer','')='' THEN RETURN '{"code":"invalid_argument"}'; END IF;

    IF op='owns' THEN
        RETURN jsonb_build_object('owns',EXISTS (
            SELECT 1 FROM heimdall_bindings.families f2 JOIN heimdall_bindings.session_records s2 USING (scope,family_id)
            WHERE f2.scope=ns AND f2.family_id=target AND f2.kind='human' AND f2.principal=actor
        ));
    END IF;

    -- The same row protects all relevant binding transitions. No provider
    -- request is made while this lock or a transaction is open.
    IF op='issue' OR op='revoke' THEN
        INSERT INTO heimdall_bindings.epochs(scope) VALUES(ns) ON CONFLICT DO NOTHING;
    END IF;
    PERFORM 1 FROM heimdall_bindings.epochs e WHERE e.scope=ns FOR UPDATE;
    decision_at := clock_timestamp();
    now_ms := floor(extract(epoch FROM decision_at)*1000)::bigint;

    IF op='list' THEN
        SELECT coalesce(jsonb_agg(i.info ORDER BY i.issued_at,i.family_id),'[]'::jsonb) INTO result
        FROM (
            SELECT f2.issued_at, f2.family_id, jsonb_strip_nulls(jsonb_build_object(
                'sessionId',f2.family_id,'clientId',f2.client_id,'createdAt',f2.issued_at,
                'lastSeenAt',s2.last_seen,'expiresAt',least(s2.absolute_until,s2.last_activity+s2.idle_ms),
                'deviceLabel',s2.device_label,
                'revokedAt',(
                    SELECT floor(extract(epoch FROM min(a.committed_at))*1000)::bigint
                    FROM heimdall_bindings.receipts a
                    WHERE a.scope=ns AND a.action='revoke' AND a.revision>f2.epoch AND (
                        (a.target_type='product' AND a.target_id='*') OR
                        (a.target_type='client' AND a.target_id=f2.client_id) OR
                        (a.target_type='family' AND a.target_id=f2.family_id) OR
                        (a.target_type='human' AND a.target_id=encode(sha256(convert_to(f2.principal,'UTF8')),'hex'))
                    )
                )
            )) AS info
            FROM heimdall_bindings.families f2 JOIN heimdall_bindings.session_records s2 USING (scope,family_id)
            WHERE f2.scope=ns AND f2.kind='human' AND f2.principal=target AND
                (f2.issued_at,f2.family_id)>((r->>'afterTime')::bigint,r->>'afterId')
            ORDER BY f2.issued_at,f2.family_id LIMIT (r->>'limit')::integer+1
        ) i;
        -- An otherwise empty first list still commits an audit receipt.
        INSERT INTO heimdall_bindings.epochs(scope) VALUES(ns) ON CONFLICT DO NOTHING;
        PERFORM heimdall_bindings.session_event(ns,'list',actor,target,NULL);
        RETURN jsonb_build_object('sessions',result);
    END IF;

    IF op='revoke' THEN
        IF selector='family' THEN
            IF NOT EXISTS (SELECT 1 FROM heimdall_bindings.families f2
                JOIN heimdall_bindings.session_records s2 USING (scope,family_id)
                WHERE f2.scope=ns AND f2.family_id=target AND f2.kind='human'
                    AND (r->>'admin'='true' OR f2.principal=actor))
            THEN RETURN CASE WHEN r->>'admin'='true' THEN denied ELSE '{"code":"forbidden"}'::jsonb END;
            END IF;
        ELSIF selector<>'human' AND selector<>'client' THEN RETURN '{"code":"invalid_argument"}';
        ELSIF r->>'admin' IS DISTINCT FROM 'true' AND (selector='client' OR target<>actor)
            THEN RETURN '{"code":"forbidden"}';
        END IF;
        RETURN heimdall_bindings.apply(b || jsonb_build_object('op','revoke',
            'actor',actor,'targetType',selector,'targetId',target,'operationId',r->>'operationId'));
    END IF;

    IF op='issue' THEN
        IF authenticated>now_ms THEN RETURN denied; END IF;
        result := heimdall_bindings.apply(b || jsonb_build_object('expiresAt',now_ms+(r->>'absoluteMs')::bigint));
        IF result ? 'code' THEN RETURN result; END IF;
        SELECT * INTO STRICT f FROM heimdall_bindings.families f2 WHERE f2.scope=ns AND f2.family_id=result->>'familyId';
        INSERT INTO heimdall_bindings.session_records(scope,family_id,envelope,authenticated_at,
            last_activity,last_seen,idle_ms,absolute_until,device_label)
          VALUES(ns,f.family_id,r->>'envelope',authenticated,f.issued_at,f.issued_at,idle_limit,f.expires_at,r->>'deviceLabel')
          RETURNING * INTO s;
        IF NOT heimdall_bindings.session_workspace_allowed(ns,f,s,ws,r->'rule',now_ms,decision_at) THEN
            -- Preserve the consumed proof and execution binding. A failed
            -- admission keeps no credentials and has no managed session.
            DELETE FROM heimdall_bindings.session_records WHERE scope=ns AND family_id=f.family_id;
            RETURN reauth;
        END IF;
        IF ws IS NOT NULL THEN
            INSERT INTO heimdall_bindings.session_workspace_activity VALUES(ns,f.family_id,ws,f.issued_at);
        END IF;
        PERFORM heimdall_bindings.session_event(ns,'issue',f.principal,f.family_id,client);
        RETURN result;
    END IF;

    IF op NOT IN ('inspect','check','reserve','finish') THEN RETURN '{"code":"invalid_argument"}'; END IF;
    SELECT * INTO f FROM heimdall_bindings.families f2
      WHERE f2.scope=ns AND f2.handle=b->>'handle' AND f2.client_id=client AND f2.audience=b->>'audience'
        AND f2.slot_id IS NOT DISTINCT FROM (b->>'credentialId')
        AND f2.execution_id IS NOT DISTINCT FROM (b->>'executionId');
    IF NOT FOUND THEN RETURN denied; END IF;
    IF NOT heimdall_bindings.current_binding(ns,f.epoch,client,f.kind,f.principal,f.family_id,f.slot_id,f.execution_id)
        THEN RETURN denied; END IF;
    SELECT * INTO s FROM heimdall_bindings.session_records s2 WHERE s2.scope=ns AND s2.family_id=f.family_id;
    IF NOT FOUND THEN RETURN denied; END IF;
    IF r ? 'expectedRevision' AND (r->>'expectedRevision')::bigint<>f.revision
        THEN RETURN '{"code":"conflict"}'; END IF;
    IF r ? 'expectedAccessUntil' AND (r->>'expectedAccessUntil')::bigint<=now_ms THEN RETURN denied; END IF;
    IF s.closed_at IS NOT NULL THEN RETURN reauth; END IF;
    IF least(s.absolute_until,f.issued_at+(r->>'absoluteMs')::bigint)<=now_ms THEN
        UPDATE heimdall_bindings.session_records SET closed_at=now_ms WHERE scope=ns AND family_id=f.family_id;
        RETURN reauth;
    END IF;
    IF s.last_activity+least(s.idle_ms,idle_limit)<=now_ms THEN
        UPDATE heimdall_bindings.session_records SET closed_at=now_ms WHERE scope=ns AND family_id=f.family_id;
        RETURN reauth;
    END IF;
    IF idle_limit<s.idle_ms OR f.issued_at+(r->>'absoluteMs')::bigint<s.absolute_until THEN
        UPDATE heimdall_bindings.session_records
          SET idle_ms=least(idle_ms,idle_limit),absolute_until=least(absolute_until,f.issued_at+(r->>'absoluteMs')::bigint)
          WHERE scope=ns AND family_id=f.family_id;
    END IF;
    IF NOT heimdall_bindings.session_workspace_allowed(ns,f,s,ws,r->'rule',now_ms,decision_at) THEN RETURN reauth; END IF;

    result := heimdall_bindings.apply(b);
    IF result ? 'code' THEN RETURN result; END IF;
    IF op IN ('inspect','reserve') THEN RETURN result || jsonb_build_object('envelope',s.envelope); END IF;
    IF op='finish' THEN
        UPDATE heimdall_bindings.session_records SET envelope=r->>'envelope' WHERE scope=ns AND family_id=f.family_id;
        PERFORM heimdall_bindings.session_event(ns,'refresh',f.principal,f.family_id,client);
    ELSIF r->>'activity'='true' THEN
        UPDATE heimdall_bindings.session_records SET last_activity=greatest(last_activity,now_ms),
            last_seen=CASE WHEN now_ms-last_seen>=30000 THEN now_ms ELSE last_seen END
          WHERE scope=ns AND family_id=f.family_id AND last_activity<now_ms;
        IF ws IS NOT NULL THEN
            INSERT INTO heimdall_bindings.session_workspace_activity AS w VALUES(ns,f.family_id,ws,now_ms)
              ON CONFLICT (scope,family_id,workspace_id) DO UPDATE SET last_activity=excluded.last_activity
              WHERE w.last_activity<excluded.last_activity;
        END IF;
    END IF;
    RETURN result;
EXCEPTION
    WHEN SQLSTATE 'HAUD1' THEN RETURN '{"code":"audit_unavailable"}';
    WHEN SQLSTATE 'HSE01' THEN RETURN unavailable;
END
$$;

REVOKE ALL ON ALL FUNCTIONS IN SCHEMA heimdall_bindings FROM PUBLIC;
