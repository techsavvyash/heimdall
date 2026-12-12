-- Requires the first-party binding schema. This role-facing port accepts only
-- SDK-verified inputs and shares the binding store's deployment write lock.
CREATE SCHEMA heimdall_agents;
REVOKE ALL ON SCHEMA heimdall_agents FROM PUBLIC;

CREATE TABLE heimdall_agents.agents (
    scope bytea NOT NULL REFERENCES heimdall_bindings.epochs,
    subject text NOT NULL CHECK (subject ~ '^heimdall_agent_[0-9a-f]{32}$'),
    disabled boolean NOT NULL DEFAULT false,
    PRIMARY KEY (scope, subject)
);
CREATE TABLE heimdall_agents.credentials (
    scope bytea NOT NULL,
    credential_id text NOT NULL,
    agent_subject text NOT NULL,
    provider_issuer text NOT NULL,
    provider_organization text NOT NULL,
    provider_subject text NOT NULL,
    workload_id text NOT NULL,
    spiffe_id text,
    cleanup text CHECK (cleanup IN ('pending','unknown','confirmed')),
    PRIMARY KEY (scope, credential_id),
    UNIQUE (provider_issuer, provider_subject),
    FOREIGN KEY (scope, agent_subject) REFERENCES heimdall_agents.agents,
    FOREIGN KEY (scope, credential_id) REFERENCES heimdall_bindings.slots
);
CREATE TABLE heimdall_agents.receipts (
    scope bytea NOT NULL,
    operation_id text NOT NULL,
    actor text NOT NULL,
    action text NOT NULL CHECK (action IN ('register','addCredential','rotateCredential','revokeCredential','disable')),
    fingerprint bytea NOT NULL CHECK (octet_length(fingerprint)=32),
    agent_subject text NOT NULL,
    credential_id text,
    revision bigint NOT NULL,
    committed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (scope, operation_id),
    FOREIGN KEY (scope, agent_subject) REFERENCES heimdall_agents.agents,
    FOREIGN KEY (scope, credential_id) REFERENCES heimdall_agents.credentials
);
CREATE TABLE heimdall_agents.cleanup_targets (
    scope bytea NOT NULL,
    operation_id text NOT NULL,
    credential_id text NOT NULL,
    PRIMARY KEY (scope, operation_id, credential_id),
    FOREIGN KEY (scope, operation_id) REFERENCES heimdall_agents.receipts,
    FOREIGN KEY (scope, credential_id) REFERENCES heimdall_agents.credentials
);
CREATE TABLE heimdall_agents.challenges (
    scope bytea NOT NULL,
    flow text NOT NULL CHECK (flow ~ '^[0-9a-f]{64}$'),
    credential_id text NOT NULL,
    execution_id text NOT NULL,
    execution_digest text NOT NULL CHECK (execution_digest ~ '^[0-9a-f]{64}$'),
    expires_at bigint NOT NULL,
    assertion_digest text CHECK (assertion_digest ~ '^[0-9a-f]{64}$'),
    PRIMARY KEY (scope, flow),
    UNIQUE (scope, execution_id),
    FOREIGN KEY (scope, credential_id) REFERENCES heimdall_agents.credentials
);
CREATE INDEX agent_challenge_expiry ON heimdall_agents.challenges(scope, expires_at);
CREATE TABLE heimdall_agents.families (
    scope bytea NOT NULL,
    family_id text NOT NULL,
    execution_digest text NOT NULL CHECK (execution_digest ~ '^[0-9a-f]{64}$'),
    PRIMARY KEY (scope, family_id),
    FOREIGN KEY (scope, family_id) REFERENCES heimdall_bindings.families ON DELETE CASCADE
);

CREATE FUNCTION heimdall_agents.apply(r jsonb)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog AS $$
DECLARE
    ns bytea := sha256(convert_to(jsonb_build_array(r->>'productId',r->>'environment',r->>'issuer')::text,'UTF8'));
    op text := r->>'op';
    intent jsonb := r->'intent';
    action text := intent->>'action';
    request_operation text := r->>'operationId';
    actor_ref text := r->>'actor';
    subject_ref text := coalesce(intent->>'agentSubject',r->>'agentSubject');
    slot_ref text := coalesce(intent->>'credentialId',r->>'credentialId');
    client_ref text := coalesce(intent->>'clientId',r->>'clientId');
    audience_ref text := coalesce(intent->>'audience',r->>'audience');
    workload_ref text := coalesce(intent->>'workloadId',r->>'workloadId');
    spiffe_ref text := coalesce(intent->>'spiffeId',r->>'spiffeId');
    binding_request jsonb := r->'binding';
    binding_scope jsonb := jsonb_build_object('version',1,'productId',r->>'productId',
        'environment',r->>'environment','issuer',r->>'issuer');
    credential heimdall_agents.credentials%ROWTYPE;
    slot heimdall_bindings.slots%ROWTYPE;
    prior heimdall_agents.receipts%ROWTYPE;
    stamp bigint;
    proof jsonb;
    fingerprint bytea;
    now_ms bigint;
    denied constant jsonb := '{"code":"unauthenticated"}';
    conflict constant jsonb := '{"code":"conflict"}';
    invalid constant jsonb := '{"code":"invalid_argument"}';
    missing constant jsonb := '{"code":"not_found"}';
    unavailable constant jsonb := '{"code":"unavailable"}';
BEGIN
    IF current_setting('transaction_isolation') <> 'read committed'
        OR current_setting('transaction_read_only') <> 'off' OR pg_is_in_recovery()
        OR (r->>'version') IS DISTINCT FROM '1' THEN
        RETURN unavailable;
    END IF;
    IF coalesce(r->>'productId','')='' OR coalesce(r->>'environment','')=''
        OR coalesce(r->>'issuer','')='' THEN RETURN invalid; END IF;

    IF op IN ('manage','begin','claim','issue','claimCleanup','confirmCleanup') THEN
        INSERT INTO heimdall_bindings.epochs(scope) VALUES(ns) ON CONFLICT DO NOTHING;
        SELECT e.epoch INTO STRICT stamp FROM heimdall_bindings.epochs e WHERE e.scope=ns FOR UPDATE;
    END IF;
    now_ms := floor(extract(epoch FROM clock_timestamp())*1000)::bigint;

    IF op='ready' THEN
        RETURN jsonb_build_object('ready', to_regprocedure('heimdall_bindings.apply(jsonb)') IS NOT NULL);
    END IF;
    IF op='isActive' THEN
        RETURN jsonb_build_object('active', EXISTS (SELECT 1 FROM heimdall_agents.agents a
            WHERE a.scope=ns AND a.subject=subject_ref AND NOT a.disabled));
    END IF;
    IF op='issuingAgent' THEN
        -- Execution IDs are unique in the deployment. Resolve the current
        -- family and registration without returning or accepting its handle.
        SELECT jsonb_build_object('active', true, 'familyId', f.family_id, 'revision', f.revision,
            'executionDigest', bound.execution_digest, 'providerSubject', c.provider_subject, 'keyId', s.key_id)
        INTO proof
        FROM heimdall_bindings.families f
        JOIN heimdall_agents.families bound USING (scope, family_id)
        JOIN heimdall_bindings.slots s ON s.scope=f.scope AND s.slot_id=f.slot_id
        JOIN heimdall_agents.credentials c ON c.scope=s.scope AND c.credential_id=s.slot_id
        JOIN heimdall_agents.agents a ON a.scope=c.scope AND a.subject=c.agent_subject
        WHERE f.scope=ns AND f.execution_id=r->>'executionId' AND f.kind='agent'
          AND f.principal=subject_ref AND a.subject=subject_ref AND NOT a.disabled
          AND f.client_id=client_ref AND s.client_id=client_ref
          AND f.audience=audience_ref AND s.audience=audience_ref
          AND s.agent_id=subject_ref AND NOT s.retired AND c.cleanup IS NULL
          AND c.provider_issuer=r->>'issuer' AND c.provider_organization=r->>'providerOrganization'
          AND f.issued_at<=now_ms AND f.expires_at>now_ms AND f.access_until>now_ms
          AND f.refresh_attempt IS NULL AND heimdall_bindings.current_binding(
            ns, f.epoch, f.client_id, f.kind, f.principal, f.family_id, f.slot_id, f.execution_id);
        RETURN coalesce(proof, '{"active":false}'::jsonb);
    END IF;
    IF op IN ('manage','replay','status','cleanupTargets','claimCleanup','confirmCleanup') THEN
        SELECT * INTO prior FROM heimdall_agents.receipts p WHERE p.scope=ns AND p.operation_id=request_operation;
        IF op IN ('manage','replay') THEN
            fingerprint := sha256(convert_to(jsonb_build_array(actor_ref,intent)::text,'UTF8'));
            IF prior.operation_id IS NOT NULL AND prior.fingerprint<>fingerprint THEN RETURN conflict; END IF;
            IF op='replay' AND prior.operation_id IS NULL THEN RETURN '{"found":false}'; END IF;
        ELSIF prior.operation_id IS NULL THEN
            RETURN missing;
        END IF;
        IF prior.operation_id IS NULL THEN
            IF action='register' THEN
                INSERT INTO heimdall_agents.agents(scope,subject) VALUES(ns,subject_ref);
            ELSIF action IN ('addCredential','rotateCredential','revokeCredential','disable') THEN
                PERFORM 1 FROM heimdall_agents.agents a WHERE a.scope=ns AND a.subject=subject_ref AND NOT a.disabled;
                IF NOT FOUND THEN RETURN missing; END IF;

                IF action IN ('rotateCredential','revokeCredential') THEN
                    SELECT c.* INTO credential FROM heimdall_agents.credentials c
                    WHERE c.scope=ns AND c.credential_id=CASE WHEN action='rotateCredential'
                        THEN intent->>'previousId' ELSE slot_ref END AND c.agent_subject=subject_ref AND c.cleanup IS NULL;
                    IF NOT FOUND THEN RETURN missing; END IF;
                    SELECT * INTO STRICT slot FROM heimdall_bindings.slots s
                    WHERE s.scope=ns AND s.slot_id=credential.credential_id;
                    IF action='rotateCredential' AND (credential.provider_organization IS DISTINCT FROM (r->>'providerOrganization')
                        OR client_ref IS DISTINCT FROM slot.client_id
                        OR audience_ref IS DISTINCT FROM slot.audience
                        OR workload_ref IS DISTINCT FROM credential.workload_id
                        OR spiffe_ref IS DISTINCT FROM credential.spiffe_id) THEN RETURN conflict; END IF;
                END IF;

                IF action IN ('addCredential','rotateCredential') THEN
                    proof := heimdall_bindings.apply(binding_scope || jsonb_build_object(
                        'op',CASE WHEN action='addCredential' THEN 'bind' ELSE 'rotate' END,
                        'clientId',client_ref,'audience',audience_ref,'agentId',subject_ref,
                        'credentialId',slot_ref,'previousId',credential.credential_id,'actor',actor_ref,
                        'operationId',request_operation,'machine',r->>'machineDigest','keyId',intent->>'keyId'));
                    IF proof ? 'code' THEN RETURN proof; END IF;
                    INSERT INTO heimdall_agents.credentials(
                        scope,credential_id,agent_subject,provider_issuer,provider_organization,provider_subject,workload_id,spiffe_id)
                    VALUES(ns,slot_ref,subject_ref,r->>'issuer',r->>'providerOrganization',intent->>'providerSubject',workload_ref,spiffe_ref);
                ELSE
                    proof := heimdall_bindings.apply(binding_scope || jsonb_build_object(
                        'op','revoke','clientId',coalesce(slot.client_id, r->>'managementClientId'),
                        'audience',coalesce(slot.audience,r->>'managementAudience'),'actor',actor_ref,
                        'operationId',request_operation,'targetType',CASE WHEN action='disable' THEN 'agent' ELSE 'credential' END,
                        'targetId',CASE WHEN action='disable' THEN subject_ref ELSE slot_ref END));
                    IF proof ? 'code' THEN RETURN proof; END IF;
                END IF;
                stamp := (proof->>'revision')::bigint;

                IF action IN ('rotateCredential','revokeCredential') THEN
                    UPDATE heimdall_agents.credentials c SET cleanup='pending'
                    WHERE c.scope=ns AND c.credential_id=credential.credential_id;
                ELSIF action='disable' THEN
                    UPDATE heimdall_agents.agents a SET disabled=true WHERE a.scope=ns AND a.subject=subject_ref;
                    UPDATE heimdall_agents.credentials c SET cleanup=coalesce(c.cleanup,'pending')
                    WHERE c.scope=ns AND c.agent_subject=subject_ref;
                    UPDATE heimdall_bindings.slots s SET retired=true FROM heimdall_agents.credentials c
                    WHERE c.scope=ns AND c.agent_subject=subject_ref AND s.scope=c.scope AND s.slot_id=c.credential_id;
                END IF;
            ELSE
                RETURN invalid;
            END IF;
            BEGIN
                INSERT INTO heimdall_agents.receipts(scope,operation_id,actor,action,fingerprint,agent_subject,credential_id,revision)
                VALUES(ns,request_operation,actor_ref,action,fingerprint,subject_ref,slot_ref,stamp+1) RETURNING * INTO prior;
            EXCEPTION WHEN OTHERS THEN
                RAISE EXCEPTION USING ERRCODE='HAUD1', MESSAGE='Agent command receipt unavailable';
            END;

            IF action IN ('rotateCredential','revokeCredential','disable') THEN
                INSERT INTO heimdall_agents.cleanup_targets(scope,operation_id,credential_id)
                SELECT ns,request_operation,c.credential_id FROM heimdall_agents.credentials c WHERE c.scope=ns
                    AND c.agent_subject=subject_ref AND (action='disable' OR c.credential_id=credential.credential_id);
            END IF;
        END IF;

        IF op='cleanupTargets' THEN
            RETURN jsonb_build_object('targets',coalesce((
                SELECT jsonb_agg(to_jsonb(target)) FROM (
                    SELECT c.credential_id AS "credentialId",c.provider_subject AS "providerSubject",c.cleanup AS outcome
                    FROM heimdall_agents.cleanup_targets t JOIN heimdall_agents.credentials c USING (scope,credential_id)
                    WHERE t.scope=ns AND t.operation_id=request_operation AND c.cleanup<>'confirmed'
                      AND c.provider_organization=r->>'providerOrganization'
                    ORDER BY c.cleanup='unknown', c.credential_id LIMIT 16
                ) target),'[]'::jsonb));
        ELSIF op IN ('claimCleanup','confirmCleanup') THEN
            UPDATE heimdall_agents.credentials c SET cleanup=CASE WHEN op='claimCleanup' THEN 'unknown' ELSE 'confirmed' END
            FROM heimdall_agents.cleanup_targets t WHERE t.scope=ns AND t.operation_id=request_operation
              AND t.credential_id=slot_ref AND c.scope=t.scope AND c.credential_id=t.credential_id
              AND c.provider_organization=r->>'providerOrganization'
              AND c.cleanup IN ('pending',CASE WHEN op='claimCleanup' THEN 'pending' ELSE 'unknown' END);
            RETURN jsonb_build_object('updated',FOUND);
        END IF;

        RETURN jsonb_strip_nulls(jsonb_build_object('operationId',request_operation,'agentSubject',prior.agent_subject,
            'credentialId',prior.credential_id,'action',prior.action,'revision',prior.revision,
            'providerCleanup', (SELECT CASE WHEN bool_or(c.cleanup='unknown') THEN 'unknown'
                WHEN bool_or(c.cleanup='pending') THEN 'pending' WHEN count(*)>0 THEN 'confirmed' END
            FROM heimdall_agents.cleanup_targets t JOIN heimdall_agents.credentials c USING(scope,credential_id)
            WHERE t.scope=ns AND t.operation_id=request_operation)));
    END IF;

    IF op NOT IN ('begin','claim','issue','verify') THEN RETURN invalid; END IF;
    SELECT c.* INTO credential FROM heimdall_agents.credentials c
        JOIN heimdall_agents.agents a ON a.scope=c.scope AND a.subject=c.agent_subject
        JOIN heimdall_bindings.slots s ON s.scope=c.scope AND s.slot_id=c.credential_id
        WHERE c.scope=ns AND c.credential_id=slot_ref AND NOT a.disabled AND c.cleanup IS NULL AND NOT s.retired
            AND c.provider_organization=r->>'providerOrganization'
            AND s.client_id=client_ref AND s.audience=audience_ref AND c.workload_id=workload_ref
            AND c.spiffe_id IS NOT DISTINCT FROM spiffe_ref;
    IF NOT FOUND OR (r->>'executionUntil')::bigint<=now_ms THEN RETURN denied; END IF;
    SELECT * INTO STRICT slot FROM heimdall_bindings.slots s WHERE s.scope=ns AND s.slot_id=slot_ref;

    IF op='claim' THEN
        UPDATE heimdall_agents.challenges c SET assertion_digest=r->>'assertionDigest'
        FROM heimdall_bindings.flows b
        WHERE c.scope=ns AND c.flow=r->>'flowDigest' AND c.credential_id=slot_ref
          AND c.execution_digest=r->>'executionDigest' AND c.expires_at>now_ms AND c.assertion_digest IS NULL
          AND credential.provider_subject=r->>'assertionSubject' AND slot.key_id=r->>'assertionKey'
          AND b.scope=c.scope AND b.handle=c.flow AND b.expires_at>now_ms
          AND heimdall_bindings.current_binding(ns,b.epoch,client_ref,'agent',credential.agent_subject,
              NULL,slot_ref,c.execution_id);
        IF NOT FOUND THEN RETURN denied; END IF;
        RETURN jsonb_build_object('providerSubject',credential.provider_subject,'keyId',slot.key_id);
    END IF;

    IF binding_request->>'clientId' IS DISTINCT FROM client_ref OR binding_request->>'audience' IS DISTINCT FROM audience_ref
        OR binding_request->>'credentialId' IS DISTINCT FROM slot_ref
        OR binding_request->>'executionId' IS DISTINCT FROM (r->>'executionId') THEN RETURN denied; END IF;
    binding_request := binding_request || binding_scope || jsonb_build_object('op',op);

    IF op='begin' THEN
        IF NOT heimdall_bindings.current_binding(ns,stamp,client_ref,'agent',credential.agent_subject,
            NULL,slot_ref,r->>'executionId') THEN RETURN denied; END IF;
        IF EXISTS (SELECT 1 FROM heimdall_bindings.families f WHERE f.scope=ns AND f.execution_id=r->>'executionId')
            THEN RETURN denied; END IF;
        DELETE FROM heimdall_agents.challenges c WHERE c.scope=ns AND c.expires_at<=now_ms;
        proof := heimdall_bindings.apply(binding_request);
        IF proof ? 'code' THEN RETURN proof; END IF;
        INSERT INTO heimdall_agents.challenges(scope,flow,credential_id,execution_id,execution_digest,expires_at)
        VALUES(ns,binding_request->>'flow',slot_ref,r->>'executionId',r->>'executionDigest',least(now_ms+60000,(r->>'executionUntil')::bigint));
        RETURN proof;
    ELSIF op='issue' THEN
        DELETE FROM heimdall_agents.challenges c WHERE c.scope=ns AND c.flow=binding_request->>'flow'
          AND c.credential_id=slot_ref AND c.execution_digest=r->>'executionDigest'
          AND c.expires_at>now_ms AND c.assertion_digest=binding_request->>'proof';
        IF NOT FOUND THEN RETURN denied; END IF;
        proof := heimdall_bindings.apply(binding_request);
        IF proof ? 'code' THEN RETURN proof; END IF;
        IF proof->>'principal' IS DISTINCT FROM credential.agent_subject THEN RETURN denied; END IF;
        INSERT INTO heimdall_agents.families(scope,family_id,execution_digest)
        VALUES(ns,proof->>'familyId',r->>'executionDigest');
        RETURN proof;
    END IF;

    proof := heimdall_bindings.apply(binding_request);
    IF proof ? 'code' THEN RETURN proof; END IF;
    IF proof->>'principal' IS DISTINCT FROM credential.agent_subject OR NOT EXISTS (
        SELECT 1 FROM heimdall_agents.families f WHERE f.scope=ns AND f.family_id=proof->>'familyId'
            AND f.execution_digest=r->>'executionDigest') THEN RETURN denied; END IF;
    RETURN proof || jsonb_build_object('providerSubject',credential.provider_subject,'keyId',slot.key_id);
EXCEPTION WHEN unique_violation THEN RETURN conflict;
    WHEN SQLSTATE 'HAUD1' THEN RETURN '{"code":"audit_unavailable"}';
END
$$;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA heimdall_agents FROM PUBLIC;
