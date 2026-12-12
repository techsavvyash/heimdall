package main

import (
	"context"
	"encoding/json"

	h "github.com/techsavvyash/heimdall/sdk/go"
)

type authorityConfig struct {
	Clients        []h.ClientPolicy
	Delegation     *h.DelegationLimits
	OrganizationID string
	TrustDomain    *string
}

// The private test controller supplies the verified workload and the application's
// approval separately from the request, which carries only an opaque reference.
type authorityHost struct {
	Proofs    map[string]json.RawMessage
	Tasks     map[string]h.TaskLimits
	Resources map[string]string
	Excluded  string
}

func lookup[T any](ctx context.Context, ref any) (T, error) {
	var result T
	key, ok := ref.(string)
	if !ok || key == "" || json.Unmarshal(settings(ctx).Proofs[key], &result) != nil {
		return result, h.ErrUnauthenticated
	}
	return result, nil
}

type hostVerifier struct{}

func (hostVerifier) VerifyRegistration(ctx context.Context, ref any) (h.AgentWorkloadRegistration, error) {
	return lookup[h.AgentWorkloadRegistration](ctx, ref)
}
func (hostVerifier) Verify(ctx context.Context, ref any) (h.AgentWorkloadInvocation, error) {
	return lookup[h.AgentWorkloadInvocation](ctx, ref)
}
func configureAuthority(opt *h.Options, s options) {
	cfg := s.Authority
	agent := &h.AgentOptions{
		OrganizationID: cfg.OrganizationID, Workload: hostVerifier{},
		ManagementCredential: func(context.Context) (string, error) { return s.AdminToken, nil },
		Authorize: func(_ context.Context, actor h.Identity, _ string, _ h.AgentOperationTarget) (bool, error) {
			return actor.Subject == s.Operator, nil
		},
	}
	if cfg.TrustDomain != nil {
		agent.Spiffe = &h.AgentSpiffeBinding{TrustDomain: *cfg.TrustDomain, Verify: func(ctx context.Context, ref any) (h.AgentSpiffeProof, error) {
			v, err := lookup[struct{ SVID h.AgentSpiffeProof }](ctx, ref)
			return v.SVID, err
		}}
	}
	opt.ResourceAccess = func(ctx context.Context, r h.ResourceRef) (bool, error) {
		return r.Type == "invoice" && settings(ctx).Resources[r.ID] == r.WorkspaceID, nil
	}
	opt.Authority = &h.AuthorityOptions{
		Clients: cfg.Clients, Delegation: cfg.Delegation, Agents: agent,
		VerifyHumanWorkload: lookup[h.HumanWorkload],
		ResolveTask: func(ctx context.Context, a h.TaskAssignment) (h.TaskLimits, error) {
			v, ok := settings(ctx).Tasks[a.ExecutionID]
			if !ok {
				return h.TaskLimits{}, h.ErrForbidden
			}
			return v, nil
		},
		Constrain: func(ctx context.Context, _ h.AuthorityScope, check h.AuthorityCheck) (bool, error) {
			return check.Actor.Subject != settings(ctx).Excluded, nil
		},
	}
}
func dispatch[T, R any](raw json.RawMessage, op func(T) (R, error)) (any, error) {
	var i T
	if json.Unmarshal(raw, &i) != nil {
		return nil, h.ErrInvalidArgument
	}
	return op(i)
}
func manage[T, R any](ctx context.Context, q request, p *h.Principal, op func(context.Context, *h.Principal, T) (R, error)) (any, error) {
	return dispatch(q.Input, func(input T) (R, error) { return op(ctx, p, input) })
}
func (w *worker) authorityCommand(ctx context.Context, q request, actor *h.Principal) (any, error) {
	agents := w.app.Agents()
	tenant := w.app.Tenant(q.Workspace)
	switch q.Op {
	case "agent.register":
		return manage(ctx, q, actor, agents.Register)
	case "agent.addCredential":
		return manage(ctx, q, actor, agents.AddCredential)
	case "agent.rotateCredential":
		return manage(ctx, q, actor, agents.RotateCredential)
	case "agent.revokeCredential":
		return manage(ctx, q, actor, agents.RevokeCredential)
	case "agent.disable":
		return manage(ctx, q, actor, agents.Disable)
	case "agent.status":
		return manage(ctx, q, actor, agents.Status)
	case "agent.retryCleanup":
		return manage(ctx, q, actor, agents.RetryCleanup)
	case "agent.begin":
		return dispatch(q.Input, func(input h.AgentBeginInput) (h.AgentChallenge, error) { return agents.Begin(ctx, input) })
	case "agent.issue":
		return dispatch(q.Input, func(input h.AgentIssueInput) (h.IssuedAgentCredential, error) { return agents.Issue(ctx, input) })
	case "task.bind":
		return dispatch(q.Input, func(i h.BindExecutionInput) (h.ExecutionReceipt, error) {
			return w.app.Executions().Bind(ctx, q.Execution, i)
		})
	case "task.authenticate":
		p, err := w.app.Executions().Authenticate(ctx, q.Execution)
		if err != nil {
			return nil, err
		}
		w.actors[q.Actor] = p
		c, ok := p.Execution()
		if !ok {
			return nil, h.ErrUnavailable
		}
		out := record{"subject": p.Identity().Subject, "kind": p.Kind(), "clientId": p.ClientID(), "mode": c.Mode, "authority": c.Authority.Subject}
		if c.Initiator != nil {
			out["initiator"] = c.Initiator.Subject
		}
		return out, nil
	case "task.create":
		return manage(ctx, q, actor, tenant.Delegations().Create)
	case "task.restrict":
		return manage(ctx, q, actor, tenant.Delegations().Restrict)
	case "task.revoke":
		return manage(ctx, q, actor, tenant.Delegations().Revoke)
	case "task.instruct":
		return manage(ctx, q, actor, tenant.Instructions().Authorize)
	case "task.can":
		allowed, err := tenant.Resource("invoice", q.Target).Can(ctx, actor, q.Permission)
		return record{"allowed": allowed}, err
	}
	return nil, h.ErrInvalidArgument
}
