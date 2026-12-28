package auditflow

import (
	"context"
	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
	"github.com/techsavvyash/heimdall/sdk/go/internal/execution"
	"github.com/techsavvyash/heimdall/sdk/go/internal/identity"
)

func (a *Authentication) EnableClients(clients *execution.Registry) error {
	if a == nil || a.resolveBinding == nil || clients == nil || a.clients != nil {
		return contract.ErrInvalidArgument
	}
	a.clients = clients
	return nil
}
func (a *Authentication) auditActor(p *identity.Principal) map[string]any {
	actor := map[string]any{"kind": "user", "issuer": p.Identity().Issuer, "subject": p.Identity().Subject}
	if p.Kind() == "agent" {
		actor["kind"] = "agent"
	}
	if task := identity.ExecutionOf(p); task != nil {
		actor["execution"] = task.Audit
	} else if a.clients != nil && p.ClientID() != "" {
		actor["clientId"] = p.ClientID()
	}
	return actor
}
func (a *Authentication) VerifyExecution(ctx context.Context, resolve func(context.Context) (identity.ExecutionIdentity, error)) (*identity.Principal, error) {
	if a == nil || ctx == nil || a.clients == nil || a.resolveBinding == nil || resolve == nil {
		return nil, contract.ErrInvalidArgument
	}
	return a.verify(ctx, func(ctx context.Context) (*identity.Principal, error) {
		task, err := resolve(ctx)
		if err != nil {
			return nil, err
		}
		if !a.clients.Accepts(task.ClientID, task.Actor.Kind, task.Context.Mode) {
			return nil, contract.ErrUnauthenticated
		}
		return a.verifier.BindExecution(task)
	})
}
func (a *Authentication) CurrentHuman(ctx context.Context, p *identity.Principal, workspace string, authorized bool) error {
	if !a.Owns(p) || identity.ExecutionOf(p) != nil || p.Kind() != "human" || p.ClientID() == "" {
		return contract.ErrUnauthenticated
	}
	if e := a.verifier.CheckScope(ctx, p, workspace, authorized); e != nil {
		return e
	}
	allowed, err := a.permitsTenant(ctx, p, workspace)
	if err != nil {
		return err
	}
	if !allowed {
		return contract.ErrForbidden
	}
	return nil
}
func (a *Authentication) CheckBusiness(ctx context.Context, p *identity.Principal, tenant, permission, model string, version int, evaluate func(context.Context) (bool, error)) (bool, error) {
	return a.checkTargetPermission(ctx, p, tenant, permission, model, version, "", nil, false, func(c context.Context, _ string) (bool, error) { return evaluate(c) }, identity.BusinessTarget{Permission: permission})
}

// CheckHandoff authenticates the request before the delegation engine checks
// its exact issuer authority and target. An empty target is internal only.
func (a *Authentication) CheckHandoff(ctx context.Context, p *identity.Principal, tenant, action, model string, version int, evaluate func(context.Context) (bool, error)) (bool, error) {
	return a.checkTargetPermission(ctx, p, tenant, action, model, version, "", nil, false, func(c context.Context, _ string) (bool, error) { return evaluate(c) }, identity.BusinessTarget{})
}
func (a *Authentication) clientAllows(p *identity.Principal, tenant, permission string, business []identity.BusinessTarget) bool {
	if identity.IsOAuth(p) {
		// Client scopes and current tenant permissions still apply below.
		if len(business) != 1 || business[0].ResourceType != "" || !identity.OAuthAllows(p, tenant, business[0].Permission) {
			return false
		}
	}
	if task := identity.ExecutionOf(p); task != nil {
		if len(business) != 1 || tenant == "" || task.Context.WorkspaceID != tenant || a.clients == nil {
			return false
		}
		target := business[0]
		if target.Permission == "" {
			return true
		}
		_, ok := a.clients.Rule(p.ClientID(), target.Permission, target.ResourceType)
		return ok
	}
	if a.clients == nil {
		return true
	}
	if p.Kind() != "human" || !a.clients.Accepts(p.ClientID(), "human", "independent") {
		return false
	}
	if len(business) == 0 {
		return a.clients.Control(p.ClientID(), permission)
	}
	target := business[0]
	if target.Permission == "" {
		return true
	}
	_, ok := a.clients.RuleWithScopes(p.ClientID(), target.Permission, target.ResourceType, p.GrantedScopes())
	return ok
}
