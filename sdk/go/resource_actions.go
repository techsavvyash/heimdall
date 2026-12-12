package heimdall

import "context"

// CanWithAttributes accepts trusted, current product facts for a managed resource.
func (r *Resource) CanWithAttributes(ctx context.Context, actor *Principal, permission string, attributes Attributes) (bool, error) {
	if r == nil || r.client == nil || r.client.records == nil {
		return false, ErrInvalidArgument
	}
	result, err := r.client.records.check(ctx, r.ref, actor, permission, "", "", attributes, false)
	return result.Allowed, err
}
func (r *Resource) RequireWithAttributes(ctx context.Context, actor *Principal, permission string, attributes Attributes) error {
	ok, err := r.CanWithAttributes(ctx, actor, permission, attributes)
	if err != nil {
		return err
	}
	if !ok {
		return ErrForbidden
	}
	return nil
}

// CanAt binds the decision to a specific immutable incarnation. Use it when a
// product transaction will also condition its write on this version.
func (r *Resource) CanAt(ctx context.Context, actor *Principal, permission, incarnation string, attributes Attributes) (bool, error) {
	if r == nil || r.client == nil || r.client.records == nil || incarnation == "" {
		return false, ErrInvalidArgument
	}
	result, err := r.client.records.check(ctx, r.ref, actor, permission, "", incarnation, attributes, false)
	return result.Allowed, err
}
func (r *Resource) RequireAt(ctx context.Context, actor *Principal, permission, incarnation string, attributes Attributes) error {
	ok, err := r.CanAt(ctx, actor, permission, incarnation, attributes)
	if err != nil {
		return err
	}
	if !ok {
		return ErrForbidden
	}
	return nil
}
func (r *Resource) management() *resourceAdministration {
	if r == nil || r.client == nil || r.client.records == nil || !tenantID.MatchString(r.ref.WorkspaceID) || !tenantID.MatchString(r.ref.ID) {
		return nil
	}
	return r.client.records.records.administration
}
func (r *Resource) Initialize(ctx context.Context, actor *Principal, input ResourceInitializeInput) (ResourceMutationStatus, error) {
	adm := r.management()
	if adm == nil {
		return ResourceMutationStatus{}, ErrInvalidArgument
	}
	return adm.initialize(ctx, r.ref, actor, input)
}
func (r *Resource) Grant(ctx context.Context, actor *Principal, input ResourceGrantInput) (ResourceMutationStatus, error) {
	adm := r.management()
	if adm == nil {
		return ResourceMutationStatus{}, ErrInvalidArgument
	}
	return adm.grant(ctx, r.ref, actor, input)
}
func (r *Resource) Revoke(ctx context.Context, actor *Principal, input ResourceRevokeInput) (ResourceMutationStatus, error) {
	adm := r.management()
	if adm == nil {
		return ResourceMutationStatus{}, ErrInvalidArgument
	}
	return adm.revoke(ctx, r.ref, actor, input)
}
func (r *Resource) Retire(ctx context.Context, actor *Principal, input ResourceRetireInput) (ResourceMutationStatus, error) {
	adm := r.management()
	if adm == nil {
		return ResourceMutationStatus{}, ErrInvalidArgument
	}
	return adm.retire(ctx, r.ref, actor, input)
}
func (t *Tenant) RecoverResource(ctx context.Context, actor *Principal, input ResourceRecoveryInput) (ResourceMutationStatus, error) {
	if t == nil || t.client == nil || t.client.records == nil || !tenantID.MatchString(t.id) {
		return ResourceMutationStatus{}, ErrInvalidArgument
	}
	return t.client.records.records.administration.recover(ctx, t.id, actor, input)
}
