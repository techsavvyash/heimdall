package heimdall

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"testing"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
	"github.com/techsavvyash/heimdall/sdk/go/internal/resources"
)

type unreachableResourceGraph struct{ managedResourceGraph }

func TestResourceManagementCapture(t *testing.T) {
	manifest := contract.Manifest{
		ProductID: "ledger", Version: 1,
		Resources: map[string]contract.ResourceDefinition{
			"document": {
				Relations: map[string]contract.ResourceRelation{
					"author": {Kind: "user", Manage: "share"},
					"viewer": {Kind: "workspace_members", Manage: "share"},
				},
				Permissions: map[string][][]string{"share": {{"workspace:document.manage"}}},
			},
		},
	}
	artifact := contract.TenantModel{
		ModelHash: strings.Repeat("a", 64),
		Resources: map[string]contract.ResourceMapping{
			"document": {
				Type: "resource_document", Permissions: map[string]string{"share": "p_0"},
				Relations: map[string]contract.ResourceRelationMapping{
					"author": {Kind: "user", Assignment: "r_0", Manage: "m_0"},
					"viewer": {Kind: "workspace_members", Assignment: "r_1", Manage: "m_1"},
				},
			},
		},
	}
	options := &ResourceManagementOptions{
		Lookup:           func(context.Context, ResourceRef) (string, error) { return "lifetime", nil },
		CreatorRelations: map[string]string{"document": "author"},
	}
	config, err := captureResourceManagement(options, manifest, artifact)
	if err != nil {
		t.Fatal(err)
	}
	options.CreatorRelations["document"] = "viewer"
	definition, ok := config.definition("document")
	if !ok || definition.CreatorRelation != "author" || definition.Relations["author"] !=
		(resources.Relation{Kind: "user", Assignment: "r_0", Manage: "share"}) {
		t.Fatalf("invalid captured resource definition: %+v", definition)
	}
	if _, err := captureResourceManagement(options, manifest, artifact); !errors.Is(err, ErrInvalidArgument) {
		t.Fatalf("inherited creator relation accepted: %v", err)
	}
	options.CreatorRelations["document"] = "author"
	options.CreatorRelations["other"] = "author"
	if _, err := captureResourceManagement(options, manifest, artifact); !errors.Is(err, ErrInvalidArgument) {
		t.Fatalf("unknown resource type accepted: %v", err)
	}
	delete(options.CreatorRelations, "other")
	check := func(context.Context, *Principal, string, string) (bool, error) { return true, nil }
	proof := func(context.Context, ResourceRecoveryContext, string) (bool, error) { return true, nil }
	if config.authorizeRecovery != nil {
		t.Fatal("recovery enabled without an operator policy")
	}
	options.AuthorizeRecovery = check
	if _, err := captureResourceManagement(options, manifest, artifact); !errors.Is(err, ErrInvalidArgument) {
		t.Fatalf("operator policy without proof callback: %v", err)
	}
	options.AuthorizeRecovery, options.VerifyQuiescence = nil, proof
	if _, err := captureResourceManagement(options, manifest, artifact); !errors.Is(err, ErrInvalidArgument) {
		t.Fatalf("proof callback without operator policy: %v", err)
	}
	options.AuthorizeRecovery = check
	paired, err := captureResourceManagement(options, manifest, artifact)
	if err != nil || paired.authorizeRecovery == nil || paired.verifyQuiescence == nil {
		t.Fatalf("paired recovery inputs: %+v %v", paired, err)
	}
	scope := resources.Scope{
		ProductID: "ledger", Environment: "test", ModelID: "model", StoreID: "store", ManifestVersion: 1,
		ModelHash: strings.Repeat("b", 64),
	}
	if _, err := newManagedResources(t.Context(), config, &sql.DB{}, scope, unreachableResourceGraph{}, resourceAdministrationActors{}, nil); !errors.Is(err, ErrInvalidArgument) {
		t.Fatalf("mismatched pinned model accepted: %v", err)
	}
}
