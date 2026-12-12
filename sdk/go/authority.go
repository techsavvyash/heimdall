package heimdall

import (
	"context"
	"slices"

	"github.com/techsavvyash/heimdall/sdk/go/internal/configuration"
	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
	"github.com/techsavvyash/heimdall/sdk/go/internal/delegation"
	"github.com/techsavvyash/heimdall/sdk/go/internal/execution"
	"github.com/techsavvyash/heimdall/sdk/go/internal/liveauthority"
	"github.com/techsavvyash/heimdall/sdk/go/internal/modelbinding"
	"github.com/techsavvyash/heimdall/sdk/go/internal/postgres"
)

type ClientRule = execution.ClientRule
type ClientPolicy = execution.ClientPolicy
type AuthorityCheck = delegation.AuthorityCheck
type AuthorityScope = delegation.Scope
type DelegationLimits = delegation.Limits

// AuthorityOptions enables verified clients and isolated tasks on a bound deployment.
// ResolveTask and VerifyHumanWorkload are trusted host ports. They must not accept
// scope, sender binding or mode solely from the incoming request.
type AuthorityOptions struct {
	agentClients        []string
	Clients             []ClientPolicy
	Delegation          *DelegationLimits
	Agents              *AgentOptions
	ResolveTask         func(context.Context, TaskAssignment) (TaskLimits, error)
	VerifyHumanWorkload func(context.Context, any) (HumanWorkload, error)
	ParticipantSession  func(context.Context, TaskActor, string) (*SessionCredential, error)
	Constrain           func(context.Context, AuthorityScope, AuthorityCheck) (bool, error)
}
type authorityRuntime struct {
	agents  *Agents
	tasks   *Executions
	handoff *handoffs
}

func (c *Client) Agents() *Agents {
	if c == nil || c.authority == nil {
		return nil
	}
	return c.authority.agents
}
func (t *Tenant) Delegations() *Delegations {
	if t == nil || t.client == nil || t.client.authority == nil || !tenantID.MatchString(t.id) {
		return nil
	}
	return t.client.authority.handoff.delegations(t.id)
}
func (t *Tenant) Instructions() *Instructions {
	if t == nil || t.client == nil || t.client.authority == nil || !tenantID.MatchString(t.id) {
		return nil
	}
	return t.client.authority.handoff.instructions(t.id)
}
func captureAuthority(options Options, manifest contract.Manifest) (*AuthorityOptions, *execution.Registry, error) {
	src := options.Authority
	if src == nil && options.ClientPolicies == nil {
		return nil, nil, nil
	}
	if options.Identity == nil || options.Storage.BoundSessions == nil {
		return nil, nil, ErrInvalidArgument
	}
	clients := options.ClientPolicies
	if src != nil {
		if clients != nil || options.Storage.Managed == nil || options.Storage.Managed.Operations == nil || src.ResolveTask == nil {
			return nil, nil, ErrInvalidArgument
		}
		clients = src.Clients
	}
	registry, err := execution.NewRegistry(clients, func(permission, resourceType string) bool {
		if resourceType == "" {
			return slices.Contains(manifest.Permissions, permission)
		}
		_, ok := manifest.Resources[resourceType].Permissions[permission]
		return ok
	})
	if err != nil {
		return nil, nil, err
	}
	if len(registry.ClientsFor("human")) != len(options.Identity.Clients) {
		return nil, nil, ErrInvalidArgument
	}
	for _, c := range options.Identity.Clients {
		if !registry.Accepts(c.ClientID, "human", "") {
			return nil, nil, ErrInvalidArgument
		}
	}
	if src == nil {
		for _, c := range clients {
			if len(c.Principals) != 1 || c.Principals[0] != "human" || len(c.Modes) != 1 || c.Modes[0] != "independent" {
				return nil, nil, ErrInvalidArgument
			}
			for _, rule := range c.Permissions {
				if rule.RequestWith != "" || rule.DelegateWith != "" || rule.RecipientWith != "" {
					return nil, nil, ErrInvalidArgument
				}
			}
		}
		return nil, registry, nil
	}
	a := *src
	if a.Delegation != nil {
		d := *a.Delegation
		if d.MaxDepth <= 0 || d.MaxDepth > 32 || d.MaxLifetimeMS <= 0 || d.MaxLifetimeMS > 9007199254740991 {
			return nil, nil, ErrInvalidArgument
		}
		a.Delegation = &d
	}
	if (len(registry.ClientsFor("agent")) > 0) != (a.Agents != nil) {
		return nil, nil, ErrInvalidArgument
	}
	if a.Agents != nil {
		v := *a.Agents
		if v.Workload == nil || v.Authorize == nil || v.ManagementCredential == nil {
			return nil, nil, ErrInvalidArgument
		}
		if v.Spiffe != nil {
			binding := *v.Spiffe
			v.Spiffe = &binding
		}
		a.Agents = &v
	}
	for _, c := range a.Clients {
		restricted := slices.Contains(c.Modes, "delegated") || slices.Contains(c.Modes, "instructed")
		if slices.Contains(c.Modes, "delegated") && a.Delegation == nil || restricted && slices.Contains(c.Principals, "human") && a.VerifyHumanWorkload == nil {
			return nil, nil, ErrInvalidArgument
		}
	}
	a.agentClients = registry.ClientsFor("agent")
	a.Clients = nil // the registry owns a copy
	return &a, registry, nil
}
func newAuthority(ctx context.Context, c *Client, cfg configuration.Config, opts Options, profile string, registry *execution.Registry, model *modelbinding.PinnedModel, managed *ManagedStorage, managedResource ...func(context.Context, string, delegation.AuthorityCheck) (bool, error)) (*authorityRuntime, error) {
	if c.bound == nil || managed == nil || c.membership == nil || len(managedResource) > 1 {
		return nil, ErrInvalidArgument
	}
	a := *opts.Authority
	db := c.bound.storage.DB
	if err := postgres.CheckMembershipGenerationReadiness(ctx, db); err != nil {
		return nil, err
	}
	store := delegation.NewPostgresStore(db)
	if err := store.Ready(ctx); err != nil {
		return nil, err
	}
	scope := execution.Scope{ProductID: cfg.ProductID, Environment: cfg.Environment, Issuer: cfg.Issuer, Audience: cfg.Audience}
	result := &authorityRuntime{}
	tasks := &Executions{client: c, scope: scope, registry: registry, resolve: a.ResolveTask, human: a.VerifyHumanWorkload,
		modelID: cfg.OpenFGA.ModelID, version: cfg.ManifestVersion}
	engineOptions := delegation.EngineOptions{Delegation: a.Delegation}
	if a.Agents != nil {
		admin, err := newAgents(ctx, c, cfg, opts, profile, registry.ClientsFor("agent"), *a.Agents)
		if err != nil {
			return nil, err
		}
		result.agents = admin
		tasks.agents = admin.runtime
		engineOptions.IssuingAgent = func(ctx context.Context, source delegation.ExecutionEvidence) (bool, error) {
			return admin.runtime.IssuingAgent(ctx, source.Executor.Subject, source.ClientID, source.ExecutionID)
		}
	}
	live := liveauthority.Options{Scope: scope, DB: db, Registry: registry, Model: model, Allows: managed.Allows, Constrain: a.Constrain}
	if len(managedResource) == 1 {
		live.ManagedResource = managedResource[0]
	}
	if access := opts.ResourceAccess; live.ManagedResource == nil && access != nil {
		live.ResourceAccess = func(ctx context.Context, workspace, kind, id string) (bool, error) {
			return access(ctx, ResourceRef{WorkspaceID: workspace, Type: kind, ID: id})
		}
	}
	live.Active = func(ctx context.Context, actor delegation.ActorRef, workspace string) (bool, error) {
		if actor.Kind == "agent" {
			if tasks.agents == nil {
				return false, nil
			}
			return tasks.agents.IsActive(ctx, actor.Subject)
		}
		if a.ParticipantSession != nil {
			session, err := a.ParticipantSession(ctx, TaskActor(actor), workspace)
			if err != nil {
				return false, err
			}
			if session != nil {
				p, err := c.Authenticate(ctx, *session)
				if err != nil {
					return false, err
				}
				if p.Identity().Subject != actor.Subject || p.Identity().Issuer != actor.Issuer {
					return false, nil
				}
				err = c.authentication.CurrentHuman(ctx, p, workspace, false)
				return err == nil, err
			}
		}
		ok, err := c.bound.provider.ActiveParticipant(ctx, actor.Subject)
		if err != nil || !ok {
			return false, err
		}
		err = c.bound.checkWorkspace(ctx, workspace, cfg.ClientID, actor.Subject, nil)
		return err == nil, err
	}
	resolver, err := liveauthority.New(live)
	if err != nil {
		return nil, err
	}
	engine, err := delegation.NewEngine(store, resolver, engineOptions)
	if err != nil {
		return nil, err
	}
	if err = c.authentication.EnableClients(registry); err != nil {
		return nil, err
	}
	tasks.engine = engine
	result.tasks = tasks
	result.handoff = newHandoffs(c, cfg, opts, engine)
	return result, nil
}
