package heimdall

import (
	"context"
	"database/sql"
	"time"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
	"github.com/techsavvyash/heimdall/sdk/go/internal/postgres"
	"github.com/techsavvyash/heimdall/sdk/go/internal/resources"
)

type resourceManagementConfig struct {
	productID, modelHash string
	manifestVersion      int
	definition           func(string) (resources.Definition, bool)
	lookup               func(context.Context, ResourceRef) (string, error)
	authorizeLifecycle   func(context.Context, *Principal, ResourceRef, string, string) (bool, error)
	authorizeRecovery    func(context.Context, *Principal, string, string) (bool, error)
	verifyQuiescence     func(context.Context, ResourceRecoveryContext, string) (bool, error)
}

// Capture compiled graph mappings and product options before startup I/O.
func captureResourceManagement(
	options *ResourceManagementOptions, manifest contract.Manifest, artifact contract.TenantModel,
) (*resourceManagementConfig, error) {
	if options == nil {
		return nil, nil
	}
	if options.Lookup == nil || (options.AuthorizeRecovery == nil) != (options.VerifyQuiescence == nil) ||
		len(manifest.Resources) == 0 || len(manifest.Resources) != len(artifact.Resources) {
		return nil, ErrInvalidArgument
	}
	for kind, creator := range options.CreatorRelations {
		spec, known := manifest.Resources[kind]
		if !known || spec.Relations[creator].Kind != "user" {
			return nil, ErrInvalidArgument
		}
	}
	definitions := make(map[string]resources.Definition, len(manifest.Resources))
	for kind, spec := range manifest.Resources {
		mapping, known := artifact.Resources[kind]
		if !known || len(mapping.Relations) != len(spec.Relations) {
			return nil, ErrInvalidArgument
		}
		definition := resources.Definition{
			GraphType: mapping.Type, CreatorRelation: options.CreatorRelations[kind],
			Relations: make(map[string]resources.Relation, len(spec.Relations)),
		}
		for relation, relationSpec := range spec.Relations {
			compiled, known := mapping.Relations[relation]
			_, isDeclared := spec.Permissions[relationSpec.Manage]
			if !known || compiled.Kind != relationSpec.Kind || !isDeclared || mapping.Permissions[relationSpec.Manage] == "" {
				return nil, ErrInvalidArgument
			}
			definition.Relations[relation] = resources.Relation{
				Assignment: compiled.Assignment, Kind: compiled.Kind, Manage: relationSpec.Manage,
			}
		}
		if !resources.ValidDefinition(definition, kind) {
			return nil, ErrInvalidArgument
		}
		definitions[kind] = definition
	}
	verify := options.VerifyQuiescence
	if verify == nil {
		verify = func(context.Context, ResourceRecoveryContext, string) (bool, error) { return false, nil }
	}
	return &resourceManagementConfig{
		productID: manifest.ProductID, manifestVersion: manifest.Version, modelHash: artifact.ModelHash,
		definition: func(kind string) (resources.Definition, bool) {
			definition, ok := definitions[kind]
			return definition, ok
		},
		lookup: options.Lookup, authorizeLifecycle: options.AuthorizeLifecycle, authorizeRecovery: options.AuthorizeRecovery, verifyQuiescence: verify,
	}, nil
}

type managedResourceGraph interface {
	CheckMembership(ctx context.Context, user, workspaceID string) (bool, error)
	HasTuple(context.Context, resources.Tuple) (bool, error)
	CheckTuple(context.Context, resources.Tuple) (bool, error)
	WriteTuples(context.Context, []resources.Tuple, []resources.Tuple) error
}

type managedResources struct {
	reader         *resources.Runtime
	administration *resourceAdministration
}

func newManagedResources(
	ctx context.Context, config *resourceManagementConfig, db *sql.DB, scope resources.Scope,
	graph managedResourceGraph, actors resourceAdministrationActors, now func() time.Time,
) (*managedResources, error) {
	if ctx == nil || config == nil || db == nil || graph == nil ||
		config.productID != scope.ProductID || config.manifestVersion != scope.ManifestVersion || config.modelHash != scope.ModelHash {
		return nil, ErrInvalidArgument
	}
	store, err := resources.NewStore(db)
	if err != nil {
		return nil, err
	}
	base := resources.Options{
		Store: store, Scope: scope, Now: now,
		Graph: resources.Graph{Has: graph.HasTuple, Check: graph.CheckTuple, Write: graph.WriteTuples},
		Lookup: func(ctx context.Context, ref resources.ResourceRef) (string, error) {
			return config.lookup(ctx, ResourceRef(ref))
		},
		Definition: config.definition,
		Generation: func(ctx context.Context, workspace, user string) (int64, error) {
			return postgres.ReadMembershipGeneration(ctx, db, contract.WorkspaceScope{
				ProductID: scope.ProductID, Environment: scope.Environment, WorkspaceID: workspace,
			}, user)
		},
		Member: func(ctx context.Context, workspace, user string) (bool, error) {
			return graph.CheckMembership(ctx, user, workspace)
		},
		VerifyQuiescence: config.verifyQuiescence,
	}
	administration, err := newResourceAdministration(base, actors)
	if err != nil {
		return nil, err
	}
	base.Authorize = func(context.Context, resources.Command) (bool, error) { return false, nil }
	base.Audit = func(context.Context, resources.MutationAudit) error { return ErrForbidden }
	reader, err := resources.NewRuntime(base)
	if err != nil {
		return nil, err
	}
	if err := postgres.CheckMembershipGenerationReadiness(ctx, db); err != nil {
		return nil, err
	}
	if err := reader.Ready(ctx); err != nil {
		return nil, err
	}
	return &managedResources{reader: reader, administration: administration}, nil
}

func (r *managedResources) evaluate(
	ctx context.Context, ref resources.ResourceRef, evaluatePolicy func(resources.Consult) (bool, error),
) (bool, error) {
	return r.reader.Evaluate(ctx, ref, evaluatePolicy)
}

func (r *managedResources) resolve(ctx context.Context, workspaceID, kind, incarnation string) (*resources.ResourceRef, error) {
	return r.reader.Resolve(ctx, workspaceID, kind, incarnation)
}
