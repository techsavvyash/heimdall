package heimdall

import (
	"context"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
	"github.com/techsavvyash/heimdall/sdk/go/internal/resources"
)

// ResourceManagementOptions configures authoritative business lookup, authorship
// and operator recovery for the managed resource profile.
type ResourceManagementOptions struct {
	// Lookup returns the immutable incarnation for the scoped record. Return an
	// empty value when the record is absent and an error when lookup failed.
	Lookup func(context.Context, ResourceRef) (string, error)
	// CreatorRelations selects the declared user relation that holds authorship by type.
	CreatorRelations map[string]string
	// AuthorizeLifecycle authorizes the initialize and retire actions.
	AuthorizeLifecycle func(ctx context.Context, actor *Principal, resource ResourceRef, incarnation, action string) (bool, error)
	// AuthorizeRecovery authorizes the verified operator for recovery in the selected workspace.
	AuthorizeRecovery func(ctx context.Context, actor *Principal, workspaceID, operationID string) (bool, error)
	// VerifyQuiescence verifies deployment evidence that prior graph writers and
	// their requests have drained.
	VerifyQuiescence func(ctx context.Context, operation ResourceRecoveryContext, proof string) (bool, error)
}

// ResourceRecoveryContext identifies the operation and pinned graph to which
// the deployment's quiescence proof applies.
type ResourceRecoveryContext = resources.RecoveryContext

type ResourceRetireInput struct{ Incarnation, IdempotencyKey string }

type ResourceInitializeInput struct {
	Incarnation, IdempotencyKey string
	// ExpiresAt is the exclusive Unix millisecond deadline for positive creator access.
	ExpiresAt *int64
}

type ResourceRevokeInput struct {
	Incarnation, IdempotencyKey, Relation string
	// Set Target for a direct user relation. Leave it nil for a workspace-members relation.
	Target *Identity
}

type ResourceGrantInput struct {
	Incarnation, IdempotencyKey, Relation string
	// Set Target for a direct user relation. Leave it nil for a workspace-members relation.
	Target *Identity
	// ExpiresAt is the exclusive Unix millisecond deadline for the assignment.
	ExpiresAt *int64
}

type ResourceRecoveryInput struct{ OperationID, Proof string }

type ResourceMutationStatus struct{ OperationID, Status string }

type resourceAdministrationActors struct {
	verify         func(context.Context, *Principal, string, string) (string, error)
	verifyRecovery func(context.Context, *Principal, string, string) (string, error)
	authorize      func(context.Context, *Principal, resources.Command) (bool, error)
	audit          func(context.Context, *Principal, resources.MutationAudit) error
}

type resourceAdministration struct {
	base   resources.Options
	actors resourceAdministrationActors
}

func newResourceAdministration(base resources.Options, actors resourceAdministrationActors) (*resourceAdministration, error) {
	if actors.verify == nil || actors.authorize == nil || actors.audit == nil {
		return nil, ErrInvalidArgument
	}
	return &resourceAdministration{base: base, actors: actors}, nil
}

func (a *resourceAdministration) bind(actor *Principal) (*resources.Runtime, error) {
	options := a.base
	options.Authorize = func(ctx context.Context, command resources.Command) (bool, error) {
		return a.actors.authorize(ctx, actor, command)
	}
	options.Audit = func(ctx context.Context, event resources.MutationAudit) error {
		return a.actors.audit(ctx, actor, event)
	}
	return resources.NewRuntime(options)
}

func (a *resourceAdministration) initialize(
	ctx context.Context, ref ResourceRef, actor *Principal, input ResourceInitializeInput,
) (ResourceMutationStatus, error) {
	return a.mutate(ctx, ref, actor, resources.Mutation{
		Kind: resources.Initialize, Incarnation: input.Incarnation,
		IdempotencyKey: input.IdempotencyKey, ExpiresAt: input.ExpiresAt,
	})
}

func (a *resourceAdministration) grant(
	ctx context.Context, ref ResourceRef, actor *Principal, input ResourceGrantInput,
) (ResourceMutationStatus, error) {
	target, err := encodeResourceTarget(input.Target)
	if err != nil {
		return ResourceMutationStatus{}, err
	}
	return a.mutate(ctx, ref, actor, resources.Mutation{
		Kind: resources.Grant, Incarnation: input.Incarnation,
		IdempotencyKey: input.IdempotencyKey, Relation: input.Relation,
		Target: target, ExpiresAt: input.ExpiresAt,
	})
}

func (a *resourceAdministration) revoke(
	ctx context.Context, ref ResourceRef, actor *Principal, input ResourceRevokeInput,
) (ResourceMutationStatus, error) {
	target, err := encodeResourceTarget(input.Target)
	if err != nil {
		return ResourceMutationStatus{}, err
	}
	return a.mutate(ctx, ref, actor, resources.Mutation{
		Kind: resources.Revoke, Incarnation: input.Incarnation,
		IdempotencyKey: input.IdempotencyKey, Relation: input.Relation, Target: target,
	})
}

func (a *resourceAdministration) retire(
	ctx context.Context, ref ResourceRef, actor *Principal, input ResourceRetireInput,
) (ResourceMutationStatus, error) {
	return a.mutate(ctx, ref, actor, resources.Mutation{
		Kind: resources.Retire, Incarnation: input.Incarnation, IdempotencyKey: input.IdempotencyKey,
	})
}

func (a *resourceAdministration) recover(
	ctx context.Context, workspaceID string, actor *Principal, input ResourceRecoveryInput,
) (ResourceMutationStatus, error) {
	if a == nil || ctx == nil || a.actors.verifyRecovery == nil || !resources.ValidRecoveryRequest(workspaceID, input.OperationID, input.Proof) {
		return ResourceMutationStatus{}, ErrInvalidArgument
	}
	if err := contract.CheckCancellation(ctx); err != nil {
		return ResourceMutationStatus{}, err
	}
	user, err := a.actors.verifyRecovery(ctx, actor, workspaceID, input.OperationID)
	if cancelled := contract.CheckCancellation(ctx); cancelled != nil {
		return ResourceMutationStatus{}, cancelled
	}
	if err != nil {
		return ResourceMutationStatus{}, err
	}
	runtime, err := a.bind(actor)
	if err != nil {
		return ResourceMutationStatus{}, err
	}
	receipt, err := runtime.Recover(ctx, workspaceID, input.OperationID, user, input.Proof)
	return ResourceMutationStatus(receipt), err
}

func (a *resourceAdministration) mutate(
	ctx context.Context, ref ResourceRef, actor *Principal, request resources.Mutation,
) (ResourceMutationStatus, error) {
	if request.ExpiresAt != nil {
		deadline := *request.ExpiresAt
		request.ExpiresAt = &deadline
	}
	runtime, user, err := a.verified(ctx, ref.WorkspaceID, actor, string(request.Kind))
	if err != nil {
		return ResourceMutationStatus{}, err
	}
	request.Actor = user
	receipt, err := runtime.Mutate(ctx, resources.ResourceRef(ref), request)
	return ResourceMutationStatus(receipt), err
}

func (a *resourceAdministration) verified(
	ctx context.Context, workspaceID string, actor *Principal, action string,
) (*resources.Runtime, string, error) {
	if a == nil || ctx == nil || !tenantID.MatchString(workspaceID) {
		return nil, "", ErrInvalidArgument
	}
	if err := contract.CheckCancellation(ctx); err != nil {
		return nil, "", err
	}
	user, err := a.actors.verify(ctx, actor, workspaceID, action)
	if cancelled := contract.CheckCancellation(ctx); cancelled != nil {
		return nil, "", cancelled
	}
	if err != nil {
		return nil, "", err
	}
	runtime, err := a.bind(actor)
	return runtime, user, err
}

func encodeResourceTarget(target *Identity) (string, error) {
	if target == nil {
		return "", nil
	}
	return contract.EncodeIdentity(target.Issuer, target.Subject)
}
