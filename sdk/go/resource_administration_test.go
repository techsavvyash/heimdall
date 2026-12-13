package heimdall

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/techsavvyash/heimdall/sdk/go/internal/resources"
)

func TestResourceAdministrationVerifiesActionAndWorkspace(t *testing.T) {
	ctx := t.Context()
	ref := ResourceRef{WorkspaceID: "north", Type: "document", ID: "record"}
	candidate := &Principal{}
	var seen []string
	admin, err := newResourceAdministration(resources.Options{}, resourceAdministrationActors{
		verify: func(_ context.Context, actor *Principal, workspace, action string) (string, error) {
			if actor != candidate || workspace != ref.WorkspaceID {
				t.Fatal("verification received a different actor or workspace")
			}
			seen = append(seen, action)
			return "", ErrUnauthenticated
		},
		verifyRecovery: func(_ context.Context, actor *Principal, workspace, operationID string) (string, error) {
			if actor != candidate || workspace != ref.WorkspaceID || operationID != strings.Repeat("b", 64) {
				t.Fatal("recovery verification received a different actor, workspace or operation")
			}
			seen = append(seen, "recover")
			return "", ErrUnauthenticated
		},
		authorize: func(context.Context, *Principal, resources.Command) (bool, error) {
			t.Fatal("authorization ran without a verified actor")
			return false, nil
		},
		audit: func(context.Context, *Principal, resources.MutationAudit) error {
			t.Fatal("write audit ran without a verified actor")
			return nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	calls := []func() (ResourceMutationStatus, error){
		func() (ResourceMutationStatus, error) {
			return admin.initialize(ctx, ref, candidate, ResourceInitializeInput{Incarnation: "first", IdempotencyKey: "create"})
		},
		func() (ResourceMutationStatus, error) {
			return admin.grant(ctx, ref, candidate, ResourceGrantInput{Incarnation: "first", IdempotencyKey: "grant", Relation: "editor"})
		},
		func() (ResourceMutationStatus, error) {
			return admin.revoke(ctx, ref, candidate, ResourceRevokeInput{Incarnation: "first", IdempotencyKey: "revoke", Relation: "editor"})
		},
		func() (ResourceMutationStatus, error) {
			return admin.retire(ctx, ref, candidate, ResourceRetireInput{Incarnation: "first", IdempotencyKey: "retire"})
		},
		func() (ResourceMutationStatus, error) {
			return admin.recover(ctx, ref.WorkspaceID, candidate, ResourceRecoveryInput{OperationID: strings.Repeat("b", 64), Proof: "proof"})
		},
	}
	for i, action := range []string{"initialize", "grant", "revoke", "retire", "recover"} {
		receipt, err := calls[i]()
		if !errors.Is(err, ErrUnauthenticated) || receipt != (ResourceMutationStatus{}) || len(seen) != i+1 || seen[i] != action {
			t.Fatalf("%s = %+v, %v, verification = %v", action, receipt, err, seen)
		}
	}
}

func TestResourceRecoveryRequiresMaintenanceAuthorizationBeforeAccess(t *testing.T) {
	actor := &Principal{}
	operation := ResourceRecoveryInput{OperationID: strings.Repeat("b", 64), Proof: "writer-drained"}
	for _, row := range []struct {
		name            string
		enabled, cancel bool
		expected        error
		calls           int
	}{
		{"disabled", false, false, ErrInvalidArgument, 0},
		{"refused", true, false, ErrForbidden, 1},
		{"cancelled", true, true, ErrCancelled, 1},
	} {
		t.Run(row.name, func(t *testing.T) {
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			calls := 0
			actors := resourceAdministrationActors{
				verify: func(context.Context, *Principal, string, string) (string, error) {
					t.Fatal("normal mutation verification used for recovery")
					return "", ErrUnavailable
				},
				authorize: func(context.Context, *Principal, resources.Command) (bool, error) {
					t.Fatal("mutation authorization ran")
					return false, nil
				},
				audit: func(context.Context, *Principal, resources.MutationAudit) error {
					t.Fatal("operation was opened")
					return nil
				},
			}
			if row.enabled {
				actors.verifyRecovery = func(_ context.Context, candidate *Principal, workspace, id string) (string, error) {
					if candidate != actor || workspace != "north" || id != operation.OperationID {
						t.Fatal("incorrect recovery scope")
					}
					calls++
					if row.cancel {
						cancel()
						return "verified", nil
					}
					return "", ErrForbidden
				}
			}
			admin, err := newResourceAdministration(resources.Options{}, actors)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := admin.recover(ctx, "north", actor, ResourceRecoveryInput{OperationID: "invalid", Proof: operation.Proof}); !errors.Is(err, ErrInvalidArgument) || calls != 0 {
				t.Fatalf("invalid operation reached authorization: %v calls=%d", err, calls)
			}
			if _, err := admin.recover(ctx, "north", actor, operation); !errors.Is(err, row.expected) || calls != row.calls {
				t.Fatalf("recovery result: %v calls=%d", err, calls)
			}
		})
	}
}
