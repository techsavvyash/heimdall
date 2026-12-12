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

// AdmitTarget is only used within a verified composite callback. An instructed
// prerequisite is part of one guarded operation, never a separately executable
// task. Its own graph checks still apply against the executor.
func (a *Authentication) AdmitTarget(ctx context.Context, actor *identity.Principal, workspace string, target identity.BusinessTarget, prerequisite bool) (bool, error) {
	if !a.Owns(actor) {
		return false, contract.ErrUnauthenticated
	}
	if target.Permission == "" || !a.clientAllows(actor, workspace, target.Permission, []identity.BusinessTarget{target}) {
		return false, nil
	}
	task := identity.ExecutionOf(actor)
	if task == nil || (prerequisite && task.Context.Mode == "instructed") {
		return true, nil
	}
	return task.Allows(ctx, target)
}
