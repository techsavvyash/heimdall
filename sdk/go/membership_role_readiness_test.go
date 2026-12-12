package heimdall

import (
	"context"
	"errors"
	"testing"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
	"github.com/techsavvyash/heimdall/sdk/go/internal/postgres"
)

func TestMembershipMutationChecksRoleBindingOutsideTheReservationGate(t *testing.T) {
	for _, test := range []struct {
		name, lifecycle string
		blocked         bool
		pending         bool
		retiring        bool
		optIn           bool
		policyErr       error
		wantErr         error
		wantReady       bool
		wantCheck       bool
	}{
		{name: "features disabled", lifecycle: "active", wantReady: true},
		{name: "initialized and compatible", lifecycle: "active", optIn: true, wantReady: true, wantCheck: true},
		{name: "missing or incompatible", lifecycle: "active", optIn: true, policyErr: ErrUnavailable, wantErr: ErrUnavailable, wantCheck: true},
		{name: "revision changed", lifecycle: "active", optIn: true, policyErr: ErrConflict, wantErr: ErrConflict, wantCheck: true},
		{name: "reserved by other operation", lifecycle: "active", optIn: true, blocked: true, wantErr: ErrUnavailable},
		{name: "pending operation without its reservation", lifecycle: "active", optIn: true, pending: true, wantErr: ErrUnavailable},
		{name: "reserved by current operation", lifecycle: "active", optIn: true, blocked: true, pending: true, wantReady: true, wantCheck: true},
		{name: "pending with wrong model", lifecycle: "active", optIn: true, blocked: true, pending: true, policyErr: ErrUnavailable, wantErr: ErrUnavailable, wantCheck: true},
		{name: "suspended workspace retirement", lifecycle: "suspended", optIn: true, retiring: true, wantReady: true, wantCheck: true},
		{name: "suspended member write", lifecycle: "suspended", optIn: true},
	} {
		t.Run(test.name, func(t *testing.T) {
			ctx := t.Context()
			workspace := &postgres.ManagedWorkspace{
				WorkspaceRecord: contract.WorkspaceRecord{
					WorkspaceScope: contract.WorkspaceScope{WorkspaceID: "north"},
					Lifecycle:      test.lifecycle, MutationBlocked: test.blocked,
				},
				Revision: "28",
			}
			port := membershipRuntime{
				workspace: func(_ context.Context, id string) (*postgres.ManagedWorkspace, error) {
					if id != workspace.WorkspaceID {
						t.Errorf("read unexpected workspace %s", id)
					}
					return workspace, nil
				},
			}
			var checked bool
			if test.optIn {
				port.requireRoleBinding = func(c context.Context, id, revision string) error {
					if c != ctx || id != workspace.WorkspaceID || revision != workspace.Revision {
						t.Errorf("role policy check used wrong scope: %s at %s", id, revision)
					}
					checked = true
					return test.policyErr
				}
			}
			result, err := port.workspaceForMutation(ctx, workspace.WorkspaceID, test.pending, test.retiring)
			if (result == workspace) != test.wantReady || checked != test.wantCheck || !errors.Is(err, test.wantErr) {
				t.Errorf("workspace=%+v, binding checked=%v, error=%v", result, checked, err)
			}
		})
	}
}
