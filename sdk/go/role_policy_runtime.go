package heimdall

import (
	"context"
	"database/sql"
	"encoding/json"

	"github.com/techsavvyash/heimdall/sdk/go/internal/postgres"
	"github.com/techsavvyash/heimdall/sdk/go/internal/rolepolicy"
)

type rolePolicyGraph interface {
	CheckMembership(context.Context, string, string) (bool, error)
	CheckRole(context.Context, string, string, string) (bool, error)
	HasTuple(context.Context, rolepolicy.Tuple) (bool, error)
	WriteTuples(context.Context, []rolepolicy.Tuple, []rolepolicy.Tuple) error
}
type rolePolicyRuntimeInput struct {
	ProductID, Environment string
	Definition             *rolepolicy.Definition
	DB                     *sql.DB
	Options                *WorkspaceRolePolicyOptions
	Graph                  rolePolicyGraph
	ModelForBinding        func(context.Context, rolepolicy.Binding) (rolePolicyGraph, error)
	VerifyActor            func(context.Context, rolepolicy.Scope, *Principal, rolepolicy.Action) (string, error)
	HasPermission          func(context.Context, rolepolicy.Scope, *Principal, string) (bool, error)
	Audit                  func(context.Context, rolepolicy.Scope, *Principal, rolepolicy.Audit) error
}

type rolePolicyRuntime struct {
	input rolePolicyRuntimeInput
	store *rolepolicy.Postgres
	ports rolePolicyPorts
}

func newRolePolicyRuntime(input rolePolicyRuntimeInput) (*rolePolicyRuntime, error) {
	if input.Definition == nil {
		if input.Options != nil {
			return nil, ErrInvalidArgument
		}
		return nil, nil
	}
	if input.ProductID == "" || input.Environment == "" || input.DB == nil || input.Graph == nil ||
		input.Options == nil || input.VerifyActor == nil || input.HasPermission == nil || input.Audit == nil ||
		input.Options.Authorize == nil || input.Options.AuthorizeGrant == nil || input.Options.AuthorizeMaintenance == nil ||
		input.Options.VerifyQuiescence == nil ||
		(len(input.Options.PreviousDeployments) != 0 && input.ModelForBinding == nil) {
		return nil, ErrInvalidArgument
	}
	capture := *input.Options
	capture.PreviousDeployments = nil
	input.Options = &capture
	encoded, err := json.Marshal(input.Definition)
	if err != nil {
		return nil, ErrInvalidArgument
	}
	var definition rolepolicy.Definition
	if err := json.Unmarshal(encoded, &definition); err != nil {
		return nil, ErrInvalidArgument
	}
	input.Definition = &definition
	store, err := rolepolicy.NewPostgres(input.DB)
	if err != nil {
		return nil, err
	}
	runtime := &rolePolicyRuntime{input: input, store: store}
	runtime.ports = rolePolicyPorts{
		Store: store, VerifyActor: input.VerifyActor, HasPermission: input.HasPermission, Audit: input.Audit, Options: capture,
		Generation: runtime.generation,
		HasRole: func(ctx context.Context, scope rolepolicy.Scope, user, role string) (bool, error) {
			return input.Graph.CheckRole(ctx, user, scope.WorkspaceID, role)
		},
		Apply: runtime.apply, Matches: runtime.matches,
		VerifyBinding: func(ctx context.Context, binding rolepolicy.Binding) error {
			_, err := runtime.resolve(ctx, binding)
			return err
		},
	}
	if err := rolepolicy.ValidateDefinition(runtime.scope("startup"), definition); err != nil {
		return nil, err
	}
	return runtime, nil
}

func (r *rolePolicyRuntime) scope(workspaceID string) rolepolicy.Scope {
	return rolepolicy.Scope{ProductID: r.input.ProductID, Environment: r.input.Environment, WorkspaceID: workspaceID}
}
func (r *rolePolicyRuntime) Ready(ctx context.Context) error {
	if err := postgres.CheckMembershipGenerationReadiness(ctx, r.input.DB); err != nil {
		return err
	}
	return r.store.CheckReadiness(ctx)
}
func (r *rolePolicyRuntime) Allows(ctx context.Context, workspaceID string) (bool, error) {
	err := r.store.Ready(ctx, r.scope(workspaceID), r.input.Definition.Binding)
	return err == nil, err
}
func (r *rolePolicyRuntime) RequireBinding(ctx context.Context, workspaceID, revision string) error {
	return r.store.RequireBinding(ctx, r.scope(workspaceID), r.input.Definition.Binding, revision)
}
func (r *rolePolicyRuntime) MembershipTuple(ctx context.Context, user, workspaceID string) (*rolepolicy.Tuple, error) {
	if len(r.input.Definition.Mapping.CustomPermissions) == 0 {
		return nil, nil
	}
	scope := r.scope(workspaceID)
	generation, err := postgres.ReadMembershipGeneration(ctx, r.input.DB, scope, user)
	if err != nil || generation == 0 {
		return nil, err
	}
	tuple, err := rolepolicy.MembershipTuple(scope, user, generation)
	if err != nil {
		return nil, err
	}
	return &tuple, nil
}
func (r *rolePolicyRuntime) Tenant(workspaceID string) *RolePolicy {
	return newRolePolicy(*r.input.Definition, r.scope(workspaceID), r.ports)
}
func (r *rolePolicyRuntime) resolve(ctx context.Context, binding rolepolicy.Binding) (rolePolicyGraph, error) {
	if binding == r.input.Definition.Binding {
		return r.input.Graph, nil
	}
	if r.input.ModelForBinding == nil || binding.StoreID != r.input.Definition.Binding.StoreID ||
		binding.ManifestVersion >= r.input.Definition.Binding.ManifestVersion {
		return nil, ErrUnavailable
	}
	model, err := r.input.ModelForBinding(ctx, binding)
	if err != nil {
		return nil, err
	}
	if model == nil {
		return nil, ErrUnavailable
	}
	return model, nil
}
func (r *rolePolicyRuntime) generation(ctx context.Context, scope rolepolicy.Scope, user string) (int64, error) {
	generation, err := postgres.ReadMembershipGeneration(ctx, r.input.DB, scope, user)
	if err != nil || generation == 0 {
		return generation, err
	}
	active, err := r.input.Graph.CheckMembership(ctx, user, scope.WorkspaceID)
	if err != nil || !active {
		return 0, err
	}
	return generation, nil
}
func (r *rolePolicyRuntime) apply(ctx context.Context, _ rolepolicy.Scope, binding rolepolicy.Binding, changes []rolepolicy.Change) error {
	var writes, deletes []rolepolicy.Tuple
	for _, change := range changes {
		if change.Before == change.Present {
			continue
		}
		if change.Present {
			writes = append(writes, change.Tuple)
		} else {
			deletes = append(deletes, change.Tuple)
		}
	}
	if len(writes)+len(deletes) == 0 {
		return nil
	}
	model, err := r.resolve(ctx, binding)
	if err != nil {
		return err
	}
	return model.WriteTuples(ctx, writes, deletes)
}
func (r *rolePolicyRuntime) matches(ctx context.Context, _ rolepolicy.Scope, binding rolepolicy.Binding, changes []rolepolicy.Change) (bool, error) {
	if len(changes) == 0 {
		return true, nil
	}
	model, err := r.resolve(ctx, binding)
	if err != nil {
		return false, err
	}
	for _, change := range changes {
		observed, err := model.HasTuple(ctx, change.Tuple)
		if err != nil || observed != change.Present {
			return false, err
		}
	}
	return true, nil
}
