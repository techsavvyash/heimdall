package heimdall

import (
	"context"
	"slices"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
	"github.com/techsavvyash/heimdall/sdk/go/internal/rolepolicy"
)

// RolePolicyAuthorization describes the role administration request being authorized.
type RolePolicyAuthorization struct {
	ProductID, Environment, WorkspaceID string
	Action, Role                        string
	Target                              *Identity
	Permissions                         []string
}

// RolePolicyRecovery identifies the original pinned operation whose writers must be quiescent.
type RolePolicyRecovery struct {
	ProductID, Environment, WorkspaceID string
	StoreID, ModelID, ModelHash         string
	ManifestVersion                     int
	OperationID, Proof                  string
}

// RolePolicyDeployment identifies a previously published deployment of this product.
type RolePolicyDeployment struct{ ConfigJSON, ManifestJSON []byte }

// WorkspaceRolePolicyOptions supplies product permissions for workspace role administration.
type WorkspaceRolePolicyOptions struct {
	PreviousDeployments  []RolePolicyDeployment
	Authorize            func(context.Context, *Principal, RolePolicyAuthorization) (bool, error)
	AuthorizeMaintenance func(context.Context, *Principal, RolePolicyAuthorization) (bool, error)
	AuthorizeGrant       func(context.Context, *Principal, RolePolicyAuthorization, string) (bool, error)
	VerifyQuiescence     func(context.Context, *Principal, RolePolicyRecovery) (bool, error)
}

type RoleAdjustment struct {
	Role, Permission string
	Enabled          bool
	ExpectedRevision int64
	IdempotencyKey   string
}
type CustomRole struct {
	Name             string
	Permissions      []string
	ExpectedRevision int64
	IdempotencyKey   string
}
type RolePolicyUpdate struct {
	RoleID           string
	Name             *string
	Permissions      []string
	ExpectedRevision int64
	IdempotencyKey   string
}
type RolePolicyRetirement struct {
	RoleID           string
	ExpectedRevision int64
	IdempotencyKey   string
}
type WorkspaceRoleAssignment struct {
	RoleID           string
	Target           Identity
	ExpectedRevision int64
	IdempotencyKey   string
}
type RolePolicyInitialization struct{ IdempotencyKey string }
type RolePolicyRecoveryInput struct{ OperationID, Proof string }
type RolePolicyMigration struct {
	ExpectedRevision      int64
	IdempotencyKey, Proof string
}

type RolePolicySnapshot = rolepolicy.ReadResult
type RolePolicyStatus = rolepolicy.Receipt
type RolePolicyMigrationPreview = rolepolicy.MigrationPreview

type rolePolicyPorts struct {
	Store         rolepolicy.Store
	Generation    func(context.Context, rolepolicy.Scope, string) (int64, error)
	HasRole       func(context.Context, rolepolicy.Scope, string, string) (bool, error)
	Apply         func(context.Context, rolepolicy.Scope, rolepolicy.Binding, []rolepolicy.Change) error
	Matches       func(context.Context, rolepolicy.Scope, rolepolicy.Binding, []rolepolicy.Change) (bool, error)
	VerifyActor   func(context.Context, rolepolicy.Scope, *Principal, rolepolicy.Action) (string, error)
	HasPermission func(context.Context, rolepolicy.Scope, *Principal, string) (bool, error)
	Audit         func(context.Context, rolepolicy.Scope, *Principal, rolepolicy.Audit) error
	VerifyBinding func(context.Context, rolepolicy.Binding) error
	Options       WorkspaceRolePolicyOptions
}

// RolePolicy administers a workspace's activated product role policy.
type RolePolicy struct {
	definition rolepolicy.Definition
	scope      rolepolicy.Scope
	ports      rolePolicyPorts
}

func newRolePolicy(definition rolepolicy.Definition, scope rolepolicy.Scope, ports rolePolicyPorts) *RolePolicy {
	return &RolePolicy{definition: definition, scope: scope, ports: ports}
}

func (p *RolePolicy) scoped(ctx context.Context, actor *Principal, action rolepolicy.Action) (*rolepolicy.Service, string, error) {
	if ctx == nil || p == nil || p.ports.VerifyActor == nil || p.ports.HasPermission == nil || p.ports.Audit == nil {
		return nil, "", ErrInvalidArgument
	}
	if actor == nil {
		return nil, "", ErrUnauthenticated
	}
	options := p.ports.Options
	if options.Authorize == nil || options.AuthorizeMaintenance == nil || options.AuthorizeGrant == nil || options.VerifyQuiescence == nil {
		return nil, "", ErrInvalidArgument
	}
	user, err := p.ports.VerifyActor(ctx, p.scope, actor, action)
	if err != nil {
		return nil, "", err
	}
	policyScope := RolePolicyAuthorization{ProductID: p.scope.ProductID, Environment: p.scope.Environment, WorkspaceID: p.scope.WorkspaceID, Action: string(action)}
	service, err := rolepolicy.New(p.definition, rolepolicy.Ports{
		Store: p.ports.Store, Generation: p.ports.Generation, HasRole: p.ports.HasRole,
		Apply: p.ports.Apply, Matches: p.ports.Matches,
		Authorize: func(ctx context.Context, _ rolepolicy.Scope, request rolepolicy.Authorization) (bool, error) {
			body := policyScope
			body.Role, body.Permissions = request.Role, slices.Clone(request.Permissions)
			if request.Target != "" {
				identity, err := contract.DecodeIdentity(request.Target)
				if err != nil {
					return false, err
				}
				body.Target = &Identity{Issuer: identity.Issuer, Subject: identity.Subject}
			}
			switch action {
			case rolepolicy.Initialize, rolepolicy.Preview, rolepolicy.Recover, rolepolicy.Migrate:
				return options.AuthorizeMaintenance(ctx, actor, body)
			default:
				return options.Authorize(ctx, actor, body)
			}
		},
		CanGrant: func(ctx context.Context, _ rolepolicy.Scope, _ string, permission string) (bool, error) {
			allowed, err := options.AuthorizeGrant(ctx, actor, policyScope, permission)
			if err != nil || !allowed {
				return allowed, err
			}
			return p.ports.HasPermission(ctx, p.scope, actor, permission)
		},
		Audit: func(ctx context.Context, scope rolepolicy.Scope, event rolepolicy.Audit) error {
			return p.ports.Audit(ctx, scope, actor, event)
		},
		VerifyQuiescence: func(ctx context.Context, scope rolepolicy.Scope, binding rolepolicy.Binding, operationID, proof string) (bool, error) {
			quiescent, err := options.VerifyQuiescence(ctx, actor, RolePolicyRecovery{
				ProductID: scope.ProductID, Environment: scope.Environment, WorkspaceID: scope.WorkspaceID,
				StoreID: binding.StoreID, ModelID: binding.ModelID, ModelHash: binding.ModelHash, ManifestVersion: binding.ManifestVersion,
				OperationID: operationID, Proof: proof,
			})
			if err != nil || !quiescent {
				return quiescent, err
			}
			if p.ports.VerifyBinding != nil {
				if err := p.ports.VerifyBinding(ctx, binding); err != nil {
					return false, err
				}
			}
			return true, nil
		},
	})
	return service, user, err
}

func (p *RolePolicy) Read(ctx context.Context, actor *Principal) (RolePolicySnapshot, error) {
	service, user, err := p.scoped(ctx, actor, rolepolicy.Read)
	if err != nil {
		return RolePolicySnapshot{}, err
	}
	return service.Read(ctx, p.scope, user)
}
func (p *RolePolicy) Set(ctx context.Context, actor *Principal, input RoleAdjustment) (RolePolicyStatus, error) {
	service, user, err := p.scoped(ctx, actor, rolepolicy.Set)
	if err != nil {
		return RolePolicyStatus{}, err
	}
	return service.Set(ctx, p.scope, user, rolepolicy.Adjustment{
		Request: rolepolicy.Request{ExpectedRevision: input.ExpectedRevision, IdempotencyKey: input.IdempotencyKey},
		Role:    input.Role, Permission: input.Permission, Enabled: input.Enabled,
	})
}
func (p *RolePolicy) Create(ctx context.Context, actor *Principal, input CustomRole) (RolePolicyStatus, error) {
	service, user, err := p.scoped(ctx, actor, rolepolicy.Create)
	if err != nil {
		return RolePolicyStatus{}, err
	}
	return service.Create(ctx, p.scope, user, rolepolicy.CustomRole{
		Request: rolepolicy.Request{ExpectedRevision: input.ExpectedRevision, IdempotencyKey: input.IdempotencyKey},
		Name:    input.Name, Permissions: slices.Clone(input.Permissions),
	})
}
func (p *RolePolicy) Update(ctx context.Context, actor *Principal, input RolePolicyUpdate) (RolePolicyStatus, error) {
	service, user, err := p.scoped(ctx, actor, rolepolicy.Update)
	if err != nil {
		return RolePolicyStatus{}, err
	}
	return service.Update(ctx, p.scope, user, rolepolicy.RoleUpdate{
		Request: rolepolicy.Request{ExpectedRevision: input.ExpectedRevision, IdempotencyKey: input.IdempotencyKey},
		RoleID:  input.RoleID, Name: input.Name, Permissions: slices.Clone(input.Permissions),
	})
}
func (p *RolePolicy) Retire(ctx context.Context, actor *Principal, input RolePolicyRetirement) (RolePolicyStatus, error) {
	service, user, err := p.scoped(ctx, actor, rolepolicy.Retire)
	if err != nil {
		return RolePolicyStatus{}, err
	}
	return service.Retire(ctx, p.scope, user, rolepolicy.Retirement{
		Request: rolepolicy.Request{ExpectedRevision: input.ExpectedRevision, IdempotencyKey: input.IdempotencyKey},
		RoleID:  input.RoleID,
	})
}
func (p *RolePolicy) Assign(ctx context.Context, actor *Principal, input WorkspaceRoleAssignment) (RolePolicyStatus, error) {
	return p.changeAssignment(ctx, actor, input, rolepolicy.Assign)
}
func (p *RolePolicy) Unassign(ctx context.Context, actor *Principal, input WorkspaceRoleAssignment) (RolePolicyStatus, error) {
	return p.changeAssignment(ctx, actor, input, rolepolicy.Unassign)
}
func (p *RolePolicy) changeAssignment(ctx context.Context, actor *Principal, input WorkspaceRoleAssignment, action rolepolicy.Action) (RolePolicyStatus, error) {
	service, user, err := p.scoped(ctx, actor, action)
	if err != nil {
		return RolePolicyStatus{}, err
	}
	target, err := contract.EncodeIdentity(input.Target.Issuer, input.Target.Subject)
	if err != nil {
		return RolePolicyStatus{}, err
	}
	request := rolepolicy.Assignment{
		Retirement: rolepolicy.Retirement{
			Request: rolepolicy.Request{ExpectedRevision: input.ExpectedRevision, IdempotencyKey: input.IdempotencyKey},
			RoleID:  input.RoleID,
		},
		Target: target,
	}
	if action == rolepolicy.Unassign {
		return service.Unassign(ctx, p.scope, user, request)
	}
	return service.Assign(ctx, p.scope, user, request)
}
func (p *RolePolicy) Initialize(ctx context.Context, actor *Principal, input RolePolicyInitialization) (RolePolicyStatus, error) {
	service, user, err := p.scoped(ctx, actor, rolepolicy.Initialize)
	if err != nil {
		return RolePolicyStatus{}, err
	}
	return service.Initialize(ctx, p.scope, user, rolepolicy.Initialization{IdempotencyKey: input.IdempotencyKey})
}
func (p *RolePolicy) Preview(ctx context.Context, actor *Principal) (RolePolicyMigrationPreview, error) {
	service, user, err := p.scoped(ctx, actor, rolepolicy.Preview)
	if err != nil {
		return RolePolicyMigrationPreview{}, err
	}
	return service.Preview(ctx, p.scope, user)
}
func (p *RolePolicy) Recover(ctx context.Context, actor *Principal, input RolePolicyRecoveryInput) (RolePolicyStatus, error) {
	service, user, err := p.scoped(ctx, actor, rolepolicy.Recover)
	if err != nil {
		return RolePolicyStatus{}, err
	}
	return service.Recover(ctx, p.scope, user, input.OperationID, input.Proof)
}

func (p *RolePolicy) Migrate(ctx context.Context, actor *Principal, input RolePolicyMigration) (RolePolicyStatus, error) {
	service, user, err := p.scoped(ctx, actor, rolepolicy.Migrate)
	if err != nil {
		return RolePolicyStatus{}, err
	}
	return service.Migrate(ctx, p.scope, user, rolepolicy.Migration{
		Request: rolepolicy.Request{ExpectedRevision: input.ExpectedRevision, IdempotencyKey: input.IdempotencyKey},
		Proof:   input.Proof,
	})
}
