-- Staged binding store for the v0.6 profile. No changes to v0.5 readers.
-- A scope is a digest of the exact product, environment and issuer tuple.
CREATE SCHEMA heimdall_bindings;
REVOKE ALL ON SCHEMA heimdall_bindings FROM PUBLIC;

CREATE TABLE heimdall_bindings.epochs (
    scope bytea PRIMARY KEY CHECK (octet_length(scope) = 32),
    epoch bigint NOT NULL DEFAULT 0 CHECK (epoch BETWEEN 0 AND 9007199254740991)
);
CREATE TABLE heimdall_bindings.barriers (
    scope bytea NOT NULL REFERENCES heimdall_bindings.epochs,
    kind text NOT NULL CHECK (kind IN ('product','client','human','agent','family','credential','execution')),
    target text NOT NULL,
    epoch bigint NOT NULL CHECK (epoch > 0),
    generation bigint NOT NULL CHECK (generation > 0),
    PRIMARY KEY (scope, kind, target)
);
-- A slot can never be reused. The issuer subject, key and slot must be unique
-- even after rotation. Different slots can share one logical agent.
CREATE TABLE heimdall_bindings.slots (
    scope bytea NOT NULL REFERENCES heimdall_bindings.epochs,
    slot_id text NOT NULL,
    agent_id text NOT NULL,
    client_id text NOT NULL,
    audience text NOT NULL,
    machine text NOT NULL,
    key_id text NOT NULL,
    retired boolean NOT NULL DEFAULT false,
    PRIMARY KEY (scope, slot_id),
    UNIQUE (scope, machine),
    UNIQUE (scope, key_id)
);
CREATE TABLE heimdall_bindings.flows (
    scope bytea NOT NULL REFERENCES heimdall_bindings.epochs,
    handle text NOT NULL CHECK (handle ~ '^[0-9a-f]{64}$'),
    client_id text NOT NULL,
    audience text NOT NULL,
    slot_id text,
    execution_id text,
    epoch bigint NOT NULL,
    expires_at bigint NOT NULL,
    PRIMARY KEY (scope, handle)
);
CREATE INDEX binding_flow_expiry ON heimdall_bindings.flows(scope,expires_at);
CREATE INDEX binding_pending_execution ON heimdall_bindings.flows(scope,execution_id)
    WHERE execution_id IS NOT NULL;
CREATE TABLE heimdall_bindings.families (
    scope bytea NOT NULL REFERENCES heimdall_bindings.epochs,
    family_id text NOT NULL,
    handle text NOT NULL CHECK (handle ~ '^[0-9a-f]{64}$'),
    client_id text NOT NULL,
    audience text NOT NULL,
    kind text NOT NULL CHECK (kind IN ('human','agent')),
    principal text NOT NULL,
    slot_id text,
    execution_id text,
    epoch bigint NOT NULL,
    revision bigint NOT NULL DEFAULT 1 CHECK (revision BETWEEN 1 AND 9007199254740991),
    issued_at bigint NOT NULL,
    expires_at bigint NOT NULL CHECK (expires_at > issued_at),
    access_until bigint NOT NULL,
    refresh_digest text CHECK (refresh_digest ~ '^[0-9a-f]{64}$'),
    refresh_attempt text,
    refresh_deadline bigint,
    PRIMARY KEY(scope,family_id),
    UNIQUE(scope,handle),
    UNIQUE(scope,execution_id),
    UNIQUE(scope,refresh_digest),
    FOREIGN KEY(scope,slot_id) REFERENCES heimdall_bindings.slots,
    CHECK ((refresh_attempt IS NULL) = (refresh_deadline IS NULL)),
    CHECK ((kind='human' AND slot_id IS NULL AND execution_id IS NULL)
        OR (kind='agent' AND slot_id IS NOT NULL AND execution_id IS NOT NULL AND refresh_digest IS NULL))
);
-- Consumed code/assertion/refresh fingerprints, never provider credentials.
CREATE TABLE heimdall_bindings.proofs (
    scope bytea NOT NULL REFERENCES heimdall_bindings.epochs,
    digest text NOT NULL CHECK (digest ~ '^[0-9a-f]{64}$'),
    PRIMARY KEY(scope,digest)
);
-- Immutable command receipt and local outbox, committed with the cutoff.
CREATE TABLE heimdall_bindings.receipts (
    scope bytea NOT NULL REFERENCES heimdall_bindings.epochs,
    operation_id text NOT NULL,
    actor text NOT NULL,
    action text NOT NULL,
    target_type text NOT NULL,
    target_id text NOT NULL,
    request_hash bytea NOT NULL CHECK (octet_length(request_hash)=32),
    revision bigint NOT NULL,
    committed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY(scope,operation_id)
);

-- The maximum epoch across applicable cutoffs is a compact generation
-- comparison. A product-wide serial advances only on a revocation. New
-- families copy the epoch captured BEFORE starting a verified login.
CREATE FUNCTION heimdall_bindings.current_binding(p_scope bytea, p_epoch bigint,
    p_client text, p_kind text, p_actor text, p_family text, p_slot text, p_execution text)
RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT NOT EXISTS (
    SELECT 1 FROM heimdall_bindings.barriers b
    -- An execution ID names a single attempt. Cancellation is terminal
    -- even if the provider has not returned and no family exists yet.
    WHERE b.scope=p_scope AND (b.kind='execution' OR b.epoch>p_epoch) AND (
      (b.kind='product' AND b.target='*') OR
      (b.kind='client' AND b.target=p_client) OR
      (b.kind=p_kind AND b.target=CASE WHEN p_kind='human' THEN encode(sha256(convert_to(p_actor,'UTF8')),'hex') ELSE p_actor END) OR
      (b.kind='family' AND b.target=p_family) OR
      (b.kind='credential' AND b.target=p_slot) OR
      (b.kind='execution' AND b.target=p_execution)))
    AND (p_kind='human' OR EXISTS (
      SELECT 1 FROM heimdall_bindings.slots s
      WHERE s.scope=p_scope AND s.slot_id=p_slot AND s.agent_id=p_actor
        AND s.client_id=p_client AND NOT s.retired))
$$;

-- This is a storage port. Only the trusted SDK supplies verified facts and
-- authorization for management commands. No HTTP or client JSON goes here.
CREATE FUNCTION heimdall_bindings.apply(r jsonb)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog AS $$
DECLARE
    op text := r->>'op';
    ns bytea := sha256(convert_to(jsonb_build_array(r->>'productId',r->>'environment',r->>'issuer')::text,'UTF8'));
    client text := r->>'clientId';
    aud text := r->>'audience';
    stamp bigint;
    now_ms bigint;
    prior heimdall_bindings.receipts%ROWTYPE;
    flow heimdall_bindings.flows%ROWTYPE;
    fam heimdall_bindings.families%ROWTYPE;
    slot heimdall_bindings.slots%ROWTYPE;
    category text := r->>'targetType';
    target text := r->>'targetId';
    fingerprint bytea;
    denied constant jsonb := '{"code":"unauthenticated"}';
    conflict constant jsonb := '{"code":"conflict"}';
    invalid constant jsonb := '{"code":"invalid_argument"}';
    unavailable constant jsonb := '{"code":"unavailable"}';
BEGIN
    IF current_setting('transaction_isolation') <> 'read committed'
        OR current_setting('transaction_read_only') <> 'off' OR pg_is_in_recovery()
        OR (r->>'version') IS DISTINCT FROM '1' THEN
        RETURN unavailable;
    END IF;
    IF op IS NULL OR coalesce(client,'')='' OR coalesce(aud,'')=''
       OR coalesce(r->>'productId','')='' OR coalesce(r->>'environment','')=''
       OR coalesce(r->>'issuer','')='' THEN RETURN invalid; END IF;

    -- Mutations and revocations serialize by deployment. Reads use a fresh
    -- primary statement snapshot without a process-local positive cache.
    IF op <> 'verify' THEN
        INSERT INTO heimdall_bindings.epochs(scope) VALUES(ns) ON CONFLICT DO NOTHING;
        SELECT e.epoch INTO STRICT stamp FROM heimdall_bindings.epochs e WHERE e.scope=ns FOR UPDATE;
    END IF;
    now_ms := floor(extract(epoch FROM clock_timestamp())*1000)::bigint;

    IF op IN ('bind','rotate','revoke') THEN
        IF category='human' THEN target:=encode(sha256(convert_to(target,'UTF8')),'hex'); END IF;
        fingerprint := sha256(convert_to(r::text,'UTF8'));
        SELECT * INTO prior FROM heimdall_bindings.receipts
          WHERE scope=ns AND operation_id=r->>'operationId';
        IF FOUND THEN
            IF prior.request_hash<>fingerprint THEN RETURN conflict; END IF;
            RETURN jsonb_build_object('revision',prior.revision,'replayed',true);
        END IF;
        IF op IN ('bind','rotate') THEN
            -- A ZITADEL subject does not distinguish its signing keys.
            IF EXISTS (SELECT 1 FROM heimdall_bindings.slots WHERE scope=ns AND
                (slot_id=r->>'credentialId' OR machine=r->>'machine' OR key_id=r->>'keyId'))
                THEN RETURN conflict; END IF;
            category:='credential';
            target:=r->>'credentialId';
            IF op='rotate' THEN
                SELECT * INTO slot FROM heimdall_bindings.slots WHERE scope=ns
                  AND slot_id=r->>'previousId' AND agent_id=r->>'agentId'
                  AND client_id=client AND audience=aud AND NOT retired;
                IF NOT FOUND THEN RETURN conflict; END IF;
                target:=slot.slot_id;
            END IF;
            INSERT INTO heimdall_bindings.slots(scope,slot_id,agent_id,client_id,audience,machine,key_id)
              VALUES(ns,r->>'credentialId',r->>'agentId',client,aud,r->>'machine',r->>'keyId');
        END IF;
        IF op<>'bind' THEN
            IF category='credential' THEN
                UPDATE heimdall_bindings.slots SET retired=true WHERE scope=ns AND slot_id=target AND NOT retired;
                IF NOT FOUND THEN RETURN conflict; END IF;
            ELSIF category='family' AND NOT EXISTS(
              SELECT 1 FROM heimdall_bindings.families WHERE scope=ns AND family_id=target)
              THEN RETURN denied;
            ELSIF category='execution' AND NOT EXISTS(
              SELECT 1 FROM heimdall_bindings.families WHERE scope=ns AND execution_id=target)
              AND NOT EXISTS(
              SELECT 1 FROM heimdall_bindings.flows WHERE scope=ns AND execution_id=target
              AND expires_at>now_ms)
              THEN RETURN denied;
            END IF;
            UPDATE heimdall_bindings.epochs SET epoch=epoch+1 WHERE scope=ns RETURNING epoch INTO stamp;
            INSERT INTO heimdall_bindings.barriers AS b(scope,kind,target,epoch,generation)
              VALUES(ns,category,target,stamp,1) ON CONFLICT ON CONSTRAINT barriers_pkey
              DO UPDATE SET generation=b.generation+1,epoch=excluded.epoch;
        END IF;
        BEGIN
            INSERT INTO heimdall_bindings.receipts(scope,operation_id,actor,action,target_type,target_id,request_hash,revision)
              VALUES(ns,r->>'operationId',r->>'actor',op,category,target,fingerprint,stamp);
        EXCEPTION WHEN OTHERS THEN
            RAISE EXCEPTION USING ERRCODE='HAUD1', MESSAGE='Binding receipt unavailable';
        END;
        RETURN jsonb_build_object('revision',stamp,'replayed',false);
    END IF;

    IF op='begin' THEN
        DELETE FROM heimdall_bindings.flows WHERE scope=ns AND expires_at<=now_ms;
        INSERT INTO heimdall_bindings.flows VALUES(ns,r->>'flow',client,aud,r->>'credentialId',r->>'executionId',stamp,now_ms+300000);
        RETURN '{}'::jsonb;
    END IF;
    IF op='issue' THEN
        DELETE FROM heimdall_bindings.flows WHERE scope=ns AND handle=r->>'flow'
           AND client_id=client AND audience=aud RETURNING * INTO flow;
        IF NOT FOUND OR flow.expires_at<=now_ms
           OR flow.handle IS DISTINCT FROM (r->>'flowDigest')
           OR flow.slot_id IS DISTINCT FROM (r->>'credentialId')
           OR flow.execution_id IS DISTINCT FROM (r->>'executionId')
           THEN RETURN denied; END IF;
        IF r->>'kind'='agent' THEN
            SELECT * INTO slot FROM heimdall_bindings.slots WHERE scope=ns
              AND machine=r->>'machine' AND slot_id=r->>'credentialId' AND key_id=r->>'keyId'
              AND client_id=client AND audience=aud AND NOT retired;
            IF NOT FOUND THEN RETURN denied; END IF;
            fam.principal:=slot.agent_id;
        ELSIF r->>'kind'='human' THEN
            fam.principal:=r->>'principal';
        ELSE RETURN denied;
        END IF;
        IF NOT heimdall_bindings.current_binding(ns,flow.epoch,client,r->>'kind',fam.principal,
            r->>'familyId',slot.slot_id,r->>'executionId') OR
            (r->>'accessUntil')::bigint<=now_ms OR (r->>'expiresAt')::bigint<=now_ms
            THEN RETURN denied; END IF;
        IF EXISTS (SELECT 1 FROM heimdall_bindings.proofs WHERE scope=ns AND digest=r->>'refreshDigest')
           OR r->>'proof'=r->>'refreshDigest' THEN RETURN denied; END IF;
        INSERT INTO heimdall_bindings.proofs VALUES(ns,r->>'proof') ON CONFLICT DO NOTHING;
        IF NOT FOUND THEN RETURN denied; END IF;
        INSERT INTO heimdall_bindings.families(scope,family_id,handle,client_id,audience,kind,principal,
          slot_id,execution_id,epoch,issued_at,expires_at,access_until,refresh_digest)
          VALUES(ns,r->>'familyId',r->>'handle',client,aud,r->>'kind',fam.principal,
           slot.slot_id,r->>'executionId',flow.epoch,now_ms,(r->>'expiresAt')::bigint,
           (r->>'accessUntil')::bigint,r->>'refreshDigest') ON CONFLICT DO NOTHING RETURNING * INTO fam;
        IF NOT FOUND THEN RETURN conflict; END IF;
    ELSIF op IN ('verify','reserve','finish') THEN
        SELECT f.* INTO fam FROM heimdall_bindings.families f
          WHERE f.scope=ns AND f.handle=r->>'handle' AND f.client_id=client AND f.audience=aud
            AND f.expires_at>now_ms AND f.execution_id IS NOT DISTINCT FROM (r->>'executionId')
            AND f.slot_id IS NOT DISTINCT FROM (r->>'credentialId')
            AND heimdall_bindings.current_binding(ns,f.epoch,client,f.kind,f.principal,
              f.family_id,f.slot_id,f.execution_id);
        IF NOT FOUND THEN RETURN denied; END IF;
        IF op='verify' AND fam.access_until<=now_ms THEN RETURN denied; END IF;
        IF op='verify' AND fam.refresh_attempt IS NOT NULL THEN
            IF fam.refresh_deadline<=now_ms THEN RETURN denied; END IF;
            RETURN unavailable;
        END IF;
        IF op='reserve' THEN
            IF fam.kind<>'human' OR fam.refresh_digest IS NULL THEN RETURN denied; END IF;
            IF fam.refresh_attempt IS NOT NULL THEN
              IF fam.refresh_deadline<=now_ms THEN RETURN denied; END IF;
              RETURN unavailable;
            END IF;
            UPDATE heimdall_bindings.families SET refresh_attempt=r->>'attempt',
              refresh_deadline=least(expires_at,now_ms+15000)
              WHERE scope=ns AND family_id=fam.family_id;
        ELSIF op='finish' THEN
            IF fam.refresh_attempt IS NULL OR fam.refresh_attempt IS DISTINCT FROM (r->>'attempt')
               OR fam.refresh_deadline<=now_ms OR fam.kind<>'human'
               OR fam.refresh_digest IS DISTINCT FROM (r->>'proof')
               OR fam.principal IS DISTINCT FROM (r->>'principal')
               OR (r->>'refreshDigest') IS NULL OR r->>'refreshDigest'=fam.refresh_digest
               OR (r->>'accessUntil')::bigint<=now_ms THEN RETURN denied; END IF;
            IF EXISTS (SELECT 1 FROM heimdall_bindings.proofs WHERE scope=ns AND digest=r->>'refreshDigest')
               OR r->>'proof'=r->>'refreshDigest' THEN RETURN denied; END IF;
            INSERT INTO heimdall_bindings.proofs VALUES(ns,r->>'proof') ON CONFLICT DO NOTHING;
            IF NOT FOUND THEN RETURN denied; END IF;
            UPDATE heimdall_bindings.families SET refresh_attempt=NULL,refresh_deadline=NULL,
              refresh_digest=r->>'refreshDigest',access_until=(r->>'accessUntil')::bigint,
              revision=revision+1 WHERE scope=ns AND family_id=fam.family_id RETURNING * INTO fam;
        END IF;
    ELSE RETURN invalid;
    END IF;
    RETURN jsonb_strip_nulls(jsonb_build_object('familyId',fam.family_id,'kind',fam.kind,
      'principal',fam.principal,'credentialId',fam.slot_id,'executionId',fam.execution_id,
      'revision',fam.revision,'issuedAt',fam.issued_at,'expiresAt',fam.expires_at));
EXCEPTION
    WHEN SQLSTATE 'HAUD1' THEN RETURN '{"code":"audit_unavailable"}'::jsonb;
    WHEN unique_violation THEN RETURN conflict;
END
$$;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA heimdall_bindings FROM PUBLIC;
