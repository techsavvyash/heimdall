package heimdall

import (
	"context"
	"database/sql"

	"github.com/techsavvyash/heimdall/sdk/go/internal/auditflow"
	"github.com/techsavvyash/heimdall/sdk/go/internal/configuration"
	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
	"github.com/techsavvyash/heimdall/sdk/go/internal/modelbinding"
	"github.com/techsavvyash/heimdall/sdk/go/internal/rolepolicy"
)

type policyAdministration struct {
	auth    *auditflow.Authentication
	model   *modelbinding.PinnedModel
	cfg     configuration.Config
	version string
}

// Verify the direct client, active principal and membership before invoking the
// product policy. Recovery must still work while the mutation gate is closed.
func (p policyAdministration) verify(ctx context.Context, actor *Principal, workspace, action string) (string, error) {
	return p.verifyWithPolicy(ctx, actor, workspace, action, nil)
}

func (p policyAdministration) verifyWithPolicy(
	ctx context.Context, actor *Principal, workspace, action string, authorize func(context.Context) (bool, error),
) (string, error) {
	var user string
	allowed, err := p.auth.CheckPermission(ctx, actor, workspace, action, p.cfg.OpenFGA.ModelID, p.cfg.ManifestVersion, func(ctx context.Context) (bool, error) {
		id := actor.Identity()
		if actor.Kind() != "human" || actor.ClientID() == "" || id.Issuer != p.cfg.Issuer {
			return false, nil
		}
		key, err := contract.EncodeIdentity(id.Issuer, id.Subject)
		if err != nil {
			return false, err
		}
		user = key
		member, err := p.model.CheckMembership(ctx, key, workspace)
		if err != nil || !member || authorize == nil {
			return member, err
		}
		if err := contract.CheckCancellation(ctx); err != nil {
			return false, err
		}
		return authorize(ctx)
	})
	if err != nil {
		return "", err
	}
	if !allowed {
		return "", ErrForbidden
	}
	return user, nil
}

func (p policyAdministration) enableRoles(ctx context.Context, client *Client, managed *ManagedStorage, db *sql.DB, options *WorkspaceRolePolicyOptions, artifact contract.TenantModel, previous func(context.Context, rolepolicy.Binding) (*modelbinding.PinnedModel, error)) error {
	cfg := p.cfg
	binding := rolepolicy.Binding{StoreID: cfg.OpenFGA.StoreID, ModelID: cfg.OpenFGA.ModelID, ModelHash: artifact.ModelHash, ManifestVersion: cfg.ManifestVersion}
	var resolver func(context.Context, rolepolicy.Binding) (rolePolicyGraph, error)
	if previous != nil {
		resolver = func(ctx context.Context, binding rolepolicy.Binding) (rolePolicyGraph, error) {
			return previous(ctx, binding)
		}
	}
	runtime, err := newRolePolicyRuntime(rolePolicyRuntimeInput{
		ModelForBinding: resolver,
		ProductID:       cfg.ProductID, Environment: cfg.Environment, Definition: &rolepolicy.Definition{Binding: binding, Mapping: *artifact.RolePolicy},
		DB: db, Options: options, Graph: p.model,
		VerifyActor: func(ctx context.Context, scope rolepolicy.Scope, actor *Principal, action rolepolicy.Action) (string, error) {
			return p.verify(ctx, actor, scope.WorkspaceID, "role_policy."+string(action))
		},
		HasPermission: func(ctx context.Context, scope rolepolicy.Scope, actor *Principal, perm string) (bool, error) {
			return client.Tenant(scope.WorkspaceID).Can(ctx, actor, perm)
		},
		Audit: func(_ context.Context, scope rolepolicy.Scope, actor *Principal, event rolepolicy.Audit) error {
			permissions := event.Permissions
			if permissions == nil {
				permissions = []string{}
			}
			return p.auth.CommitPolicy(actor, scope.WorkspaceID, "role_policy."+string(event.Action), event.Phase, event.OperationID, cfg.OpenFGA.ModelID, cfg.ManifestVersion, p.version, event.Role, event.Target, permissions, event.Recovery)
		},
	})
	if err != nil {
		return err
	}
	if err = runtime.Ready(ctx); err != nil {
		return err
	}
	if err = p.model.BindMembership(runtime.MembershipTuple); err != nil {
		return err
	}
	allows := managed.Allows
	managed.Allows = func(ctx context.Context, workspace string) (bool, error) {
		if ok, err := allows(ctx, workspace); err != nil || !ok {
			return false, err
		}
		return runtime.Allows(ctx, workspace)
	}
	client.rolesRuntime = runtime
	return nil
}

// RolePolicy returns the scoped workspace role controls when enabled by the product.
func (t *Tenant) RolePolicy() *RolePolicy {
	if t == nil || t.client == nil || t.client.rolesRuntime == nil || !tenantID.MatchString(t.id) {
		return nil
	}
	return t.client.rolesRuntime.Tenant(t.id)
}
func (m *Memberships) AssignWorkspaceRole(ctx context.Context, actor *Principal, input WorkspaceRoleAssignment) (RolePolicyStatus, error) {
	if m == nil || m.tenant.RolePolicy() == nil {
		return RolePolicyStatus{}, ErrInvalidArgument
	}
	return m.tenant.RolePolicy().Assign(ctx, actor, input)
}
func (m *Memberships) UnassignWorkspaceRole(ctx context.Context, actor *Principal, input WorkspaceRoleAssignment) (RolePolicyStatus, error) {
	if m == nil || m.tenant.RolePolicy() == nil {
		return RolePolicyStatus{}, ErrInvalidArgument
	}
	return m.tenant.RolePolicy().Unassign(ctx, actor, input)
}
