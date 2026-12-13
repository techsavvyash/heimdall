package heimdall

import (
	"context"
	"strconv"
)

// ResourceRef identifies a resource inside the client's product and environment.
type ResourceRef struct{ WorkspaceID, Type, ID string }

// ResourceAccess checks the authoritative workspace binding and active lifecycle.
// It is a trusted, read-only product adapter and must honor cancellation.
type ResourceAccess func(context.Context, ResourceRef) (bool, error)

type Resource struct {
	client *Client
	ref    ResourceRef
}

func (t *Tenant) Resource(kind, id string) *Resource {
	if t == nil {
		return nil
	}
	return &Resource{client: t.client, ref: ResourceRef{WorkspaceID: t.id, Type: kind, ID: id}}
}

func (r *Resource) Can(ctx context.Context, actor *Principal, permission string) (bool, error) {
	if r == nil || r.client == nil || r.client.resourceCheck == nil || ctx == nil ||
		!tenantID.MatchString(r.ref.WorkspaceID) || !tenantID.MatchString(r.ref.ID) {
		return false, ErrInvalidArgument
	}
	return r.client.resourceCheck(ctx, r.ref, actor, permission, "")
}

func (r *Resource) Require(ctx context.Context, actor *Principal, permission string) error {
	allowed, err := r.Can(ctx, actor, permission)
	if err != nil {
		return err
	}
	if !allowed {
		return ErrForbidden
	}
	return nil
}

type ResourceSummary struct{ ID, Name string }
type ResourceCandidate struct {
	Resource ResourceSummary
	Position string
}
type ResourceCandidatePage struct {
	Items     []ResourceCandidate
	Exhausted bool
}
type ResourceSource interface {
	Scan(context.Context, ScanOptions) (ResourceCandidatePage, error)
}

// ResourceDiscoveryRecord identifies the authoritative incarnation inspected for a candidate.
type ResourceDiscoveryRecord struct {
	ResourceRef
	Incarnation string
}

// ResourceConditions contains trusted per-call facts and an optional exact
// incarnation assertion. An empty incarnation adds no assertion.
type ResourceConditions struct {
	Attributes  Attributes
	Incarnation string
}

// ResourceDiscoveryOptions uses a scoped candidate source with a stable query key.
type ResourceDiscoveryOptions struct {
	Source      ResourceSource
	ActiveKeyID string
	Keys        map[string][]byte
	ScanBudget  int
	QueryKey    string
	// Conditions supplies fresh facts for one candidate in managed resource discovery.
	// The SDK fixes the workspace, record, incarnation and verified actor.
	Conditions func(context.Context, ResourceDiscoveryRecord, *Principal) (ResourceConditions, error)
}

type ResourcePage struct {
	Items      []ResourceSummary
	NextCursor string
}
type ResourceDiscovery struct{ scanner *WorkspaceDiscovery }

type resourceSourceAdapter struct{ source ResourceSource }

func (a resourceSourceAdapter) Scan(ctx context.Context, options ScanOptions) (CandidatePage, error) {
	page, err := a.source.Scan(ctx, options)
	if err != nil {
		return CandidatePage{}, err
	}
	if len(page.Items) > options.Limit {
		return CandidatePage{}, ErrUnavailable
	}
	result := CandidatePage{Exhausted: page.Exhausted, Items: make([]Candidate, 0, len(page.Items))}
	for _, item := range page.Items {
		result.Items = append(result.Items, Candidate{Workspace: Workspace(item.Resource), Position: item.Position})
	}
	return result, nil
}

func (d *ResourceDiscovery) List(ctx context.Context, actor *Principal, options WorkspaceListOptions) (ResourcePage, error) {
	if d == nil || d.scanner == nil {
		return ResourcePage{}, ErrInvalidArgument
	}
	page, err := d.scanner.List(ctx, actor, options)
	if err != nil {
		return ResourcePage{}, err
	}
	result := ResourcePage{NextCursor: page.NextCursor, Items: make([]ResourceSummary, 0, len(page.Items))}
	for _, item := range page.Items {
		result.Items = append(result.Items, ResourceSummary(item))
	}
	return result, nil
}

func (t *Tenant) NewResourceDiscovery(kind, permission string, options ResourceDiscoveryOptions) (*ResourceDiscovery, error) {
	if t == nil || t.client == nil || t.client.discovery == nil || t.client.resourceCheck == nil ||
		!tenantID.MatchString(t.id) || !tenantID.MatchString(options.QueryKey) ||
		!t.client.discovery.model.ResourcePermission(kind, permission) || options.Source == nil ||
		(options.Conditions != nil && t.client.records == nil) {
		return nil, ErrInvalidArgument
	}
	runtime := *t.client.discovery
	scan, err := newDiscovery(runtime, DiscoveryOptions{
		Source:      resourceSourceAdapter{options.Source},
		ActiveKeyID: options.ActiveKeyID,
		Keys:        options.Keys,
		ScanBudget:  options.ScanBudget,
	}, &resourceScan{
		workspace: t.id, scope: t.id + ":" + kind + ":" + permission + ":" + options.QueryKey + ":" + strconv.Itoa(runtime.version),
		before: func(ctx context.Context, user string) (bool, error) {
			if runtime.managed != nil {
				allowed, err := runtime.managed.Allows(ctx, t.id)
				if err != nil || !allowed {
					return false, err
				}
			}
			return runtime.model.CheckMembership(ctx, user, t.id)
		},
		check: func(ctx context.Context, actor *Principal, id, parent string) (bool, error) {
			target := ResourceRef{WorkspaceID: t.id, Type: kind, ID: id}
			if options.Conditions != nil {
				result, err := t.client.records.checkWithConditions(ctx, target, actor, permission, parent, ResourceConditions{}, false, options.Conditions)
				return result.Allowed, err
			}
			return t.client.resourceCheck(ctx, target, actor, permission, parent)
		},
	})
	if err != nil {
		return nil, err
	}
	return &ResourceDiscovery{scanner: scan}, nil
}
