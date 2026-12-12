package heimdalltest

import (
	"context"
	"fmt"
	"slices"
	"sync/atomic"
	"time"

	heimdall "github.com/techsavvyash/heimdall/sdk/go"
	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
	"github.com/techsavvyash/heimdall/sdk/go/internal/execution"
	"github.com/techsavvyash/heimdall/sdk/go/internal/identity"
)

// Heimdall is an in-memory fixture created by New.
type Heimdall struct {
	issuer, environment, policy, product string
	clock                                func() time.Time
	freshness                            int64
	principals                           *identity.FixturePrincipals
	clients                              *execution.Registry
	fixtures                             map[string]IdentityFixture
	memberships                          map[membershipKey]membershipGrants
	actions                              []string
	identityFailure                      atomic.Bool
	authorizationFailure                 atomic.Bool
	auditFailure                         atomic.Bool
}

// Dependency identifies a failure point in the fixture.
type Dependency string

const (
	Identity      Dependency = "identity"
	Authorization Dependency = "authorization"
	Audit         Dependency = "audit"
)

// SetFailure simulates an outage or restores the selected dependency.
func (h *Heimdall) SetFailure(dependency Dependency, failed bool) error {
	if h == nil || h.principals == nil {
		return heimdall.ErrInvalidArgument
	}
	switch dependency {
	case Identity:
		h.identityFailure.Store(failed)
	case Authorization:
		h.authorizationFailure.Store(failed)
	case Audit:
		h.auditFailure.Store(failed)
	default:
		return heimdall.ErrInvalidArgument
	}
	return nil
}

// Authenticate resolves a fixture label to an isolated principal.
func (h *Heimdall) Authenticate(ctx context.Context, label string) (*heimdall.Principal, error) {
	if h == nil || h.principals == nil || ctx == nil {
		return nil, heimdall.ErrInvalidArgument
	}
	if err := contract.CheckCancellation(ctx); err != nil {
		return nil, err
	}
	if h.auditFailure.Load() {
		return nil, heimdall.ErrAuditUnavailable
	}
	fixture, found := h.fixtures[label]
	if !found {
		return nil, heimdall.ErrUnauthenticated
	}
	if h.identityFailure.Load() {
		return nil, heimdall.ErrUnavailable
	}
	at := h.clock().UnixMilli()
	if !validTime(at) {
		return nil, heimdall.ErrUnavailable
	}
	if at >= fixture.ExpiresAt {
		return nil, heimdall.ErrUnauthenticated
	}
	if err := contract.CheckCancellation(ctx); err != nil {
		return nil, err
	}
	return h.principals.IssueHuman(identity.Identity{Issuer: h.issuer, Subject: fixture.Subject},
		h.product, h.environment, h.policy, fixture.ClientID, fixture.GrantedScopes, at, fixture.ExpiresAt), nil
}

// Tenant exposes the workspace authorization methods supported by the fixture.
type Tenant struct {
	h  *Heimdall
	id string
}

// Tenant binds subsequent decisions to one workspace.
func (h *Heimdall) Tenant(id string) *Tenant { return &Tenant{h: h, id: id} }

func (t *Tenant) valid(ctx context.Context) bool {
	return ctx != nil && t != nil && t.h != nil && t.h.principals != nil && identifier.MatchString(t.id)
}

func (t *Tenant) startDecision(ctx context.Context, actor *heimdall.Principal) error {
	if err := contract.CheckCancellation(ctx); err != nil {
		return err
	}
	if !t.h.principals.Owns(actor) {
		return heimdall.ErrUnauthenticated
	}
	if t.h.auditFailure.Load() {
		return heimdall.ErrAuditUnavailable
	}
	return nil
}

func (h *Heimdall) checkCurrent(actor *heimdall.Principal) error {
	if h.identityFailure.Load() {
		return heimdall.ErrUnavailable
	}
	at := h.clock().UnixMilli()
	if !validTime(at) {
		return heimdall.ErrUnavailable
	}
	if at >= actor.ExpiresAt() {
		return heimdall.ErrUnauthenticated
	}
	if at < actor.ValidatedAt() || at-actor.ValidatedAt() >= h.freshness {
		return heimdall.ErrUnavailable
	}
	return nil
}

func (t *Tenant) grants(actor *heimdall.Principal) membershipGrants {
	return t.h.memberships[membershipKey{t.id, actor.Identity().Subject}]
}

// Can applies the verified client ceiling and workspace membership grants.
func (t *Tenant) Can(ctx context.Context, actor *heimdall.Principal, permission string) (bool, error) {
	if !t.valid(ctx) || !slices.Contains(t.h.actions, permission) {
		return false, heimdall.ErrInvalidArgument
	}
	if err := t.startDecision(ctx, actor); err != nil {
		return false, err
	}
	if _, allowed := t.h.clients.RuleWithScopes(actor.ClientID(), permission, "", actor.GrantedScopes()); !allowed {
		return false, nil
	}
	if err := t.h.checkCurrent(actor); err != nil {
		return false, err
	}
	if t.h.authorizationFailure.Load() {
		return false, heimdall.ErrUnavailable
	}
	if err := contract.CheckCancellation(ctx); err != nil {
		return false, err
	}
	return t.grants(actor).permissions[permission], nil
}

// Require returns ErrForbidden for an evaluated denial.
func (t *Tenant) Require(ctx context.Context, actor *heimdall.Principal, permission string) error {
	allowed, err := t.Can(ctx, actor, permission)
	if err != nil {
		return err
	}
	if !allowed {
		return heimdall.ErrForbidden
	}
	return nil
}

// Roles returns sorted predefined workspace roles when visible to the client.
func (t *Tenant) Roles(ctx context.Context, actor *heimdall.Principal) ([]string, error) {
	if !t.valid(ctx) {
		return nil, heimdall.ErrInvalidArgument
	}
	if err := t.startDecision(ctx, actor); err != nil {
		return nil, err
	}
	if !t.h.clients.Control(actor.ClientID(), "roles.list") {
		return []string{}, nil
	}
	if err := t.h.checkCurrent(actor); err != nil {
		return nil, err
	}
	if t.h.authorizationFailure.Load() {
		return nil, heimdall.ErrUnavailable
	}
	if err := contract.CheckCancellation(ctx); err != nil {
		return nil, err
	}
	return append([]string{}, t.grants(actor).roles...), nil
}

// CheckPermissions returns a decision per action in caller order, or no results on error.
func (t *Tenant) CheckPermissions(ctx context.Context, actor *heimdall.Principal, actions []string) ([]heimdall.PermissionDecision, error) {
	if !t.valid(ctx) || len(actions) > contract.MaxAuditSnapshotChildren {
		return nil, heimdall.ErrInvalidArgument
	}
	seen := make(map[string]bool, len(actions))
	for _, permission := range actions {
		if seen[permission] || !slices.Contains(t.h.actions, permission) {
			return nil, heimdall.ErrInvalidArgument
		}
		seen[permission] = true
	}
	return t.snapshot(ctx, actor, actions)
}

// Permissions lists sorted workspace permissions for display.
func (t *Tenant) Permissions(ctx context.Context, actor *heimdall.Principal) ([]string, error) {
	if !t.valid(ctx) {
		return nil, heimdall.ErrInvalidArgument
	}
	actions := slices.Clone(t.h.actions)
	slices.Sort(actions)
	decisions, err := t.snapshot(ctx, actor, actions)
	if err != nil {
		return nil, err
	}
	allowed := make([]string, 0, len(decisions))
	for _, decision := range decisions {
		if decision.Allowed {
			allowed = append(allowed, decision.Permission)
		}
	}
	return allowed, nil
}

func (t *Tenant) snapshot(ctx context.Context, actor *heimdall.Principal, actions []string) ([]heimdall.PermissionDecision, error) {
	if err := t.startDecision(ctx, actor); err != nil {
		return nil, err
	}
	if err := t.h.checkCurrent(actor); err != nil {
		return nil, err
	}
	grants := t.grants(actor).permissions
	scopes := actor.GrantedScopes()
	decisions := make([]heimdall.PermissionDecision, 0, len(actions))
	for _, action := range actions {
		_, eligible := t.h.clients.RuleWithScopes(actor.ClientID(), action, "", scopes)
		if eligible && t.h.authorizationFailure.Load() {
			return nil, heimdall.ErrUnavailable
		}
		decisions = append(decisions, heimdall.PermissionDecision{Permission: action, Allowed: eligible && grants[action]})
	}
	if err := contract.CheckCancellation(ctx); err != nil {
		return nil, err
	}
	return decisions, nil
}

// Resource always returns ErrUnsupported because the fixture serves workspace decisions.
func (t *Tenant) Resource(_, _ string) (*heimdall.Resource, error) {
	return nil, fmt.Errorf("%w (resource)", ErrUnsupported)
}
