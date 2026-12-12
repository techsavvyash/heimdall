package auditflow

import (
	"context"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
	"github.com/techsavvyash/heimdall/sdk/go/internal/identity"
)

// CheckComposite provides the same fresh identity, client and audit envelope
// as a single check. Its SDK-owned callback checks every constituent target.
func (a *Authentication) CheckComposite(ctx context.Context, actor *identity.Principal, workspace, action, model string, version int, parent, targetType, targetID string, evaluate func(context.Context, string) (bool, error)) (bool, error) {
	if targetType == "" || targetID == "" || evaluate == nil {
		return false, contract.ErrInvalidArgument
	}
	return a.checkTargetPermission(ctx, actor, workspace, action, model, version, parent, map[string]any{"type": targetType, "id": targetID}, false, evaluate, identity.BusinessTarget{})
}

// AllowsTarget checks the client ceiling without admitting an exact task target.
func (a *Authentication) AllowsTarget(actor *identity.Principal, workspace, permission, resourceType string) (bool, error) {
	if !a.Owns(actor) {
		return false, contract.ErrUnauthenticated
	}
	return permission != "" && a.clientAllows(actor, workspace, permission, []identity.BusinessTarget{
		{Permission: permission, ResourceType: resourceType},
	}), nil
}

// AdmitTarget is only used within a verified composite callback. An instructed
// prerequisite is part of one guarded operation, never a separately executable
// task. Its own graph checks still apply against the executor.
func (a *Authentication) AdmitTarget(ctx context.Context, actor *identity.Principal, workspace string, target identity.BusinessTarget, prerequisite bool) (bool, error) {
	if allowed, err := a.AllowsTarget(actor, workspace, target.Permission, target.ResourceType); err != nil || !allowed {
		return false, err
	}
	task := identity.ExecutionOf(actor)
	if task == nil || (prerequisite && task.Context.Mode == "instructed") {
		return true, nil
	}
	return task.Allows(ctx, target)
}
