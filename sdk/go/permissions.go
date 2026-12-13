package heimdall

import (
	"context"

	"github.com/techsavvyash/heimdall/sdk/go/internal/auditflow"
)

// PermissionDecision reports the result for one workspace permission.
// A snapshot is for display. Authorize every protected action at dispatch.
type PermissionDecision = auditflow.PermissionDecision

// CheckPermissions returns one audited decision per requested workspace
// action in caller order. If a batch is incomplete it returns no results.
func (t *Tenant) CheckPermissions(ctx context.Context, actor *Principal, permissions []string) ([]PermissionDecision, error) {
	if ctx == nil || t == nil || t.client == nil || t.client.snapshot == nil || !tenantID.MatchString(t.id) {
		return nil, ErrInvalidArgument
	}
	return t.client.authentication.Snapshot(ctx, actor, t.id, *t.client.snapshot, permissions, false)
}

// Permissions returns sorted allowed workspace actions for the verified actor.
// Permissions that depend on a concrete resource are excluded.
func (t *Tenant) Permissions(ctx context.Context, actor *Principal) ([]string, error) {
	if ctx == nil || t == nil || t.client == nil || t.client.snapshot == nil || !tenantID.MatchString(t.id) {
		return nil, ErrInvalidArgument
	}
	decisions, err := t.client.authentication.Snapshot(ctx, actor, t.id, *t.client.snapshot, nil, true)
	if err != nil {
		return nil, err
	}
	out := make([]string, 0, len(decisions))
	for _, d := range decisions {
		if d.Allowed {
			out = append(out, d.Permission)
		}
	}
	return out, nil
}

func snapshotState(managed *ManagedStorage) func(context.Context, string) (auditflow.SnapshotState, error) {
	return func(ctx context.Context, tenant string) (auditflow.SnapshotState, error) {
		state := auditflow.SnapshotState{Active: true}
		if managed == nil {
			return state, nil
		}
		if managed.Workspace != nil {
			w, err := managed.Workspace(ctx, tenant)
			if err != nil {
				return state, err
			}
			if w != nil && w.MutationBlocked {
				return state, ErrUnavailable
			}
			if w == nil || w.Lifecycle != "active" {
				return auditflow.SnapshotState{}, nil
			}
			state.Revision = w.Revision
		}
		ok, err := managed.Allows(ctx, tenant)
		state.Active = ok
		return state, err
	}
}
