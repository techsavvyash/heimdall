-- Install offline with a migration owner. Give serving roles USAGE on this
-- schema and EXECUTE on apply(jsonb), without grants on its table.
CREATE SCHEMA heimdall_sign_in;
REVOKE ALL ON SCHEMA heimdall_sign_in FROM PUBLIC;

CREATE TABLE heimdall_sign_in.steps (
    scope text NOT NULL CHECK (scope ~ '^[0-9a-f]{64}$'),
    reference text NOT NULL CHECK (reference ~ '^[0-9a-f]{64}$'),
    browser text NOT NULL CHECK (browser ~ '^[0-9a-f]{64}$'),
    step text NOT NULL CHECK (step IN ('password','registration','verify_email','recovery','reset_password','federation','callback')),
    expires_at bigint NOT NULL CHECK (expires_at BETWEEN 1 AND 9007199254740991),
    sealed text NOT NULL CHECK (length(sealed) BETWEEN 39 AND 32768 AND sealed ~ '^[A-Za-z0-9_-]+$'),
    claimed boolean NOT NULL DEFAULT false,
    PRIMARY KEY (scope, reference)
);
CREATE INDEX sign_in_step_expiry ON heimdall_sign_in.steps(scope, expires_at);

CREATE FUNCTION heimdall_sign_in.apply(r jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog,heimdall_sign_in
AS $$
DECLARE
    scope_key text := r->>'scope';
    ref_key text := r->>'reference';
    browser_key text := r->>'browser';
    command text := r->>'op';
    expires bigint;
    row_state heimdall_sign_in.steps%ROWTYPE;
    denied constant jsonb := '{"code":"unauthenticated"}'::jsonb;
BEGIN
    IF r->'version' IS DISTINCT FROM '1'::jsonb OR scope_key IS NULL
      OR scope_key !~ '^[0-9a-f]{64}$' OR ref_key IS NULL OR ref_key !~ '^[0-9a-f]{64}$'
      OR browser_key IS NULL OR browser_key !~ '^[0-9a-f]{64}$' THEN
        RETURN '{"code":"invalid_argument"}'::jsonb;
    END IF;

    IF command='start' THEN
        expires := (r->>'expiresAt')::bigint;
        IF expires IS NULL OR expires<=floor(extract(epoch FROM clock_timestamp())*1000)::bigint THEN
            RETURN denied;
        END IF;
        DELETE FROM heimdall_sign_in.steps s WHERE s.scope=scope_key AND s.reference IN (
          SELECT e.reference FROM heimdall_sign_in.steps e
            WHERE e.scope=scope_key AND e.expires_at<=floor(extract(epoch FROM clock_timestamp())*1000)::bigint
            ORDER BY e.expires_at LIMIT 128 FOR UPDATE SKIP LOCKED);
        INSERT INTO heimdall_sign_in.steps(scope,reference,browser,step,expires_at,sealed)
            VALUES(scope_key,ref_key,browser_key,r->>'step',expires,r->>'sealed');
    ELSIF command='claim' THEN
        UPDATE heimdall_sign_in.steps s SET claimed=true
            WHERE s.scope=scope_key AND s.reference=ref_key AND s.browser=browser_key
              AND s.step=r->>'step' AND NOT s.claimed
              AND s.expires_at>floor(extract(epoch FROM clock_timestamp())*1000)::bigint
            RETURNING * INTO row_state;
        IF NOT FOUND THEN RETURN denied; END IF;
        RETURN jsonb_build_object('step',row_state.step,'expiresAt',row_state.expires_at,'sealed',row_state.sealed);
    ELSIF command='settle' OR command='cancel' THEN
        DELETE FROM heimdall_sign_in.steps s
            WHERE s.scope=scope_key AND s.reference=ref_key AND s.browser=browser_key
              AND (command='cancel' OR s.claimed)
              AND s.expires_at>floor(extract(epoch FROM clock_timestamp())*1000)::bigint
            RETURNING s.expires_at INTO expires;
        IF NOT FOUND THEN RETURN denied; END IF;
        IF command='settle' AND r ? 'nextReference' THEN
            IF r->>'nextReference'=ref_key OR expires IS DISTINCT FROM (r->>'expiresAt')::bigint THEN
                RAISE check_violation;
            END IF;
            INSERT INTO heimdall_sign_in.steps(scope,reference,browser,step,expires_at,sealed)
                VALUES(scope_key,r->>'nextReference',browser_key,r->>'step',expires,r->>'sealed');
        END IF;
    ELSE
        RETURN '{"code":"invalid_argument"}'::jsonb;
    END IF;
    RETURN '{}'::jsonb;
EXCEPTION
    WHEN unique_violation THEN RETURN '{"code":"conflict"}'::jsonb;
    WHEN check_violation OR not_null_violation OR invalid_text_representation THEN
        RETURN '{"code":"invalid_argument"}'::jsonb;
END
$$;
REVOKE ALL ON FUNCTION heimdall_sign_in.apply(jsonb) FROM PUBLIC;
