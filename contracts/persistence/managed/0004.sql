-- Apply in the deployment transaction after draining managed writers.
CREATE TABLE heimdall_managed.membership_generations (
    product_id text NOT NULL,
    environment text NOT NULL,
    workspace_id text NOT NULL,
    identity_hash bytea NOT NULL CHECK (octet_length(identity_hash) = 32),
    generation bigint NOT NULL CHECK (generation BETWEEN 1 AND 9007199254740991),
    active boolean NOT NULL,
    pending_operation_id text CHECK (pending_operation_id ~ '^[A-Za-z0-9_-]{1,128}$'),
    CHECK (NOT active OR pending_operation_id IS NULL),
    PRIMARY KEY (product_id, environment, workspace_id, identity_hash),
    FOREIGN KEY (product_id, environment, workspace_id)
        REFERENCES heimdall_managed.workspaces (product_id, environment, workspace_id) ON DELETE RESTRICT
);
REVOKE ALL ON heimdall_managed.membership_generations FROM PUBLIC;
CREATE INDEX membership_generations_identity ON heimdall_managed.membership_generations
    (product_id, environment, identity_hash) WHERE active OR pending_operation_id IS NOT NULL;

-- A graph observation without a completed operation is only a discovery candidate.
-- Equal timestamps can hide a removal. Treat an ambiguous ordering as inactive.
WITH history AS (
    SELECT o.*,
        row_number() OVER (lifetime ORDER BY updated_at DESC, operation_id COLLATE "C") AS newest,
        count(*) OVER (PARTITION BY product_id, environment, workspace_id, target_hash, updated_at) AS ties
    FROM heimdall_managed.operations o
    WHERE state = 'completed' AND kind NOT IN ('retire_workspace', 'revoke_owner')
    WINDOW lifetime AS (PARTITION BY product_id, environment, workspace_id, target_hash)
), proof AS (
    SELECT h.product_id, h.environment, h.workspace_id, h.target_hash,
        h.operation_id, h.kind, n.identity_hash IS NOT NULL AS denied,
        (h.ties = 1 AND h.kind NOT IN ('remove_member', 'remove_owner')
         AND w.lifecycle IN ('active', 'suspended') AND c.identity_hash IS NOT NULL) AS member
    FROM history h
    JOIN heimdall_managed.workspaces w USING (product_id, environment, workspace_id)
    LEFT JOIN heimdall_managed.membership_candidates c
        ON (c.product_id, c.environment, c.workspace_id, c.identity_hash)
         = (h.product_id, h.environment, h.workspace_id, h.target_hash)
        AND c.observed_at >= h.updated_at AND sha256(convert_to(c.principal, 'UTF8')) = h.target_hash
    LEFT JOIN heimdall.identity_denials n
        ON (n.product_id, n.environment, n.identity_hash) = (h.product_id, h.environment, h.target_hash)
    WHERE h.newest = 1
)
INSERT INTO heimdall_managed.membership_generations
    (product_id, environment, workspace_id, identity_hash, generation, active, pending_operation_id)
SELECT product_id, environment, workspace_id, target_hash, 1, member AND NOT denied,
    CASE WHEN member AND denied AND kind IN ('add_member', 'assign_roles') THEN operation_id END
FROM proof;

CREATE FUNCTION heimdall_managed.apply_membership_generation() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
    denied boolean;
    joining boolean;
    removing boolean;
    proven_member boolean;
BEGIN
    IF current_setting('heimdall.managed_writer_protocol', true) IS DISTINCT FROM '6' THEN
        RAISE EXCEPTION 'incompatible managed writer' USING ERRCODE = '55000';
    END IF;
    IF TG_OP <> 'UPDATE' THEN
        RETURN NEW;
    END IF;
    IF NEW.state <> 'completed' OR OLD.state = 'completed' THEN
        RETURN NEW;
    END IF;
    IF OLD.state <> 'confirmed' THEN
        RAISE EXCEPTION 'unconfirmed membership change' USING ERRCODE = '55000';
    END IF;
    IF NEW.kind = 'retire_workspace' THEN
        UPDATE heimdall_managed.membership_generations
        SET active = false, pending_operation_id = NULL
        WHERE (product_id, environment, workspace_id) = (NEW.product_id, NEW.environment, NEW.workspace_id)
          AND (active OR pending_operation_id IS NOT NULL);
        RETURN NEW;
    END IF;

    -- Pair with the SDK identity lock used by directory deactivation/reactivation.
    PERFORM pg_advisory_xact_lock(('x' || substr(encode(sha256(convert_to(
        'heimdall.identity.v1|' || NEW.product_id || '|' || NEW.environment || '|' ||
        encode(NEW.target_hash, 'hex'), 'UTF8')), 'hex'), 1, 16))::bit(64)::bigint);
    SELECT EXISTS (
        SELECT 1 FROM heimdall.identity_denials
        WHERE (product_id, environment, identity_hash) = (NEW.product_id, NEW.environment, NEW.target_hash)
    ) INTO denied;

    joining := NEW.kind IN ('create_workspace', 'add_member', 'import_owner');
    removing := NEW.kind IN ('remove_member', 'remove_owner');
    proven_member := joining OR NEW.kind IN ('assign_roles', 'grant_owner', 'transfer_owner');
    INSERT INTO heimdall_managed.membership_generations AS g
        (product_id, environment, workspace_id, identity_hash, generation, active, pending_operation_id)
    VALUES (NEW.product_id, NEW.environment, NEW.workspace_id, NEW.target_hash, 1,
        proven_member AND NOT denied,
        CASE WHEN denied AND NEW.kind IN ('add_member', 'assign_roles') THEN NEW.operation_id END)
    ON CONFLICT (product_id, environment, workspace_id, identity_hash) DO UPDATE
    SET generation = g.generation + CASE WHEN joining AND NOT denied AND NOT g.active THEN 1 ELSE 0 END,
        active = NOT denied AND NOT removing AND (joining OR g.active),
        pending_operation_id = CASE
            WHEN NOT denied OR removing THEN NULL
            WHEN NEW.kind IN ('add_member', 'assign_roles') THEN NEW.operation_id
            WHEN NEW.kind = 'import_owner' THEN NULL
            ELSE g.pending_operation_id
        END;
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION heimdall_managed.apply_membership_generation() FROM PUBLIC;
CREATE TRIGGER membership_generation_writer AFTER INSERT OR UPDATE ON heimdall_managed.operations
    FOR EACH ROW EXECUTE FUNCTION heimdall_managed.apply_membership_generation();

CREATE FUNCTION heimdall_managed.apply_membership_identity_denial() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
    IF TG_OP <> 'DELETE' THEN
        UPDATE heimdall_managed.membership_generations
        SET active = false, pending_operation_id = NULL
        WHERE (product_id, environment, identity_hash) = (NEW.product_id, NEW.environment, NEW.identity_hash)
          AND (active OR pending_operation_id IS NOT NULL);
        RETURN NEW;
    END IF;

    -- The directory writer deletes a denial only after checking approvals and completed
    -- enrollment receipts under the identity lock. Bind activation to the same revision,
    -- exact operation, and current membership lifetime. A denial release alone grants nothing.
    IF to_regclass('heimdall_directory.enrollments') IS NOT NULL THEN
        UPDATE heimdall_managed.membership_generations g
        SET generation = g.generation + 1, active = true, pending_operation_id = NULL
        FROM heimdall_directory.deactivations d
        JOIN heimdall_directory.enrollments e
            ON (e.product_id, e.environment, e.issuer, e.organization_id, e.subject, e.reactivation_revision)
             = (d.product_id, d.environment, d.issuer, d.organization_id, d.subject, d.revision)
        JOIN heimdall_managed.operations o
            ON (o.product_id, o.environment, o.workspace_id, o.operation_id)
             = (e.product_id, e.environment, e.workspace_id, e.operation_id)
        WHERE (d.product_id, d.environment, d.identity_hash) = (OLD.product_id, OLD.environment, OLD.identity_hash)
          AND d.completed AND NOT d.reactivation_released AND d.reason = 'inactive' AND OLD.reason = 'inactive'
          AND OLD.observed_at < d.reactivation_started_at AND o.created_at >= d.reactivation_started_at
          AND o.state = 'completed' AND o.kind IN ('add_member', 'assign_roles') AND o.target_hash = OLD.identity_hash
          AND (g.product_id, g.environment, g.workspace_id, g.identity_hash, g.pending_operation_id)
            = (o.product_id, o.environment, o.workspace_id, o.target_hash, o.operation_id)
          AND EXISTS (
              SELECT 1 FROM heimdall_managed.workspaces w
              WHERE (w.product_id, w.environment, w.workspace_id) = (g.product_id, g.environment, g.workspace_id)
                AND w.lifecycle IN ('active', 'suspended')
          );
    END IF;
    RETURN OLD;
END;
$$;
REVOKE ALL ON FUNCTION heimdall_managed.apply_membership_identity_denial() FROM PUBLIC;
CREATE TRIGGER membership_generation_denial AFTER INSERT OR UPDATE OR DELETE ON heimdall.identity_denials
    FOR EACH ROW EXECUTE FUNCTION heimdall_managed.apply_membership_identity_denial();
