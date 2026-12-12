package heimdall

import (
	"context"
	"errors"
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
			return admin.recover(ctx, ref.WorkspaceID, candidate, ResourceRecoveryInput{OperationID: "reference", Proof: "proof"})
		},
	}
	for i, action := range []string{"initialize", "grant", "revoke", "retire", "recover"} {
		receipt, err := calls[i]()
		if !errors.Is(err, ErrUnauthenticated) || receipt != (ResourceMutationStatus{}) || len(seen) != i+1 || seen[i] != action {
			t.Fatalf("%s = %+v, %v, verification = %v", action, receipt, err, seen)
		}
	}
}
