package heimdall

import (
	"context"
	"errors"
	"strconv"
	"time"

	"github.com/techsavvyash/heimdall/sdk/go/internal/agents"
	"github.com/techsavvyash/heimdall/sdk/go/internal/binding"
	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
	"github.com/techsavvyash/heimdall/sdk/go/internal/delegation"
	"github.com/techsavvyash/heimdall/sdk/go/internal/execution"
)

type TaskActor = execution.Person
type TaskTarget = delegation.Target
type TaskAssignment struct {
	Actor                                                         TaskActor
	ClientID, WorkspaceID, Audience, WorkloadID                   string
	ExecutionID, Mode, AuthorityReference, CredentialID, SpiffeID string
	ExpiresAt                                                     int64
}

// HumanWorkload must come from a trusted backend which isolates this task from other sessions.
type HumanWorkload struct {
	Actor                                                TaskActor
	ClientID, WorkspaceID, Audience, WorkloadID          string
	ExecutionID, Mode, AuthorityReference, SenderBinding string
	ExpiresAt                                            int64
}
type TaskLimits struct {
	Targets   []TaskTarget
	ExpiresAt int64
}
type ExecutionCredential struct {
	Kind             string
	Session          SessionCredential
	Handle           string
	WorkloadEvidence any
}
type BindExecutionInput struct{ OperationID string }
type ExecutionReceipt = delegation.OperationReceipt

type taskProof struct {
	assignment TaskAssignment
	evidence   delegation.ExecutionEvidence
	current    func(context.Context, bool) error
}
type Executions struct {
	client   *Client
	scope    execution.Scope
	registry *execution.Registry
	engine   *delegation.Engine
	agents   *agents.Runtime
	resolve  func(context.Context, TaskAssignment) (TaskLimits, error)
	human    func(context.Context, any) (HumanWorkload, error)
	modelID  string
	version  int
}

func (c *Client) Executions() *Executions {
	if c == nil || c.authority == nil {
		return nil
	}
	return c.authority.tasks
}
func (x *Executions) evidence(a TaskAssignment, sender string) (delegation.ExecutionEvidence, error) {
	digest, err := x.scope.BindProof(x.registry, execution.Assignment{
		Actor: a.Actor, ClientID: a.ClientID, Audience: a.Audience, WorkspaceID: a.WorkspaceID, WorkloadID: a.WorkloadID,
		ExecutionID: a.ExecutionID, Mode: a.Mode, AuthorityReference: a.AuthorityReference, CredentialID: a.CredentialID,
		SpiffeID: a.SpiffeID, SenderDigest: sender, ExpiresAt: a.ExpiresAt}, time.Now().UnixMilli())
	if err != nil {
		return delegation.ExecutionEvidence{}, err
	}
	return delegation.ExecutionEvidence{
		Executor: delegation.ActorRef(a.Actor), ClientID: a.ClientID, Audience: a.Audience, ExecutionID: a.ExecutionID,
		Mode: delegation.Mode(a.Mode), AuthorityID: a.AuthorityReference, ProofDigest: digest,
	}, nil
}
func (x *Executions) agentEvidence(v *agents.VerifiedAgent) (TaskAssignment, delegation.ExecutionEvidence, error) {
	a := TaskAssignment{Actor: TaskActor(v.Actor), ClientID: v.ClientID, Audience: v.Audience, WorkspaceID: v.WorkspaceID, WorkloadID: v.WorkloadID,
		ExecutionID: v.ExecutionID, Mode: string(v.Mode), AuthorityReference: v.AuthorityReference, CredentialID: v.CredentialID,
		SpiffeID: v.SpiffeID, ExpiresAt: v.ExpiresAt}
	ev, err := x.evidence(a, v.SenderDigest)
	return a, ev, err
}
func (x *Executions) humanWorkload(ctx context.Context, evidence any) (HumanWorkload, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	if err := contract.CheckCancellation(ctx); err != nil {
		return HumanWorkload{}, err
	}
	type result struct {
		value HumanWorkload
		err   error
	}
	done := make(chan result, 1)
	go func() {
		if err := contract.CheckCancellation(ctx); err != nil {
			done <- result{err: err}
			return
		}
		value, err := x.human(ctx, evidence)
		done <- result{value: value, err: err}
	}()
	select {
	case <-ctx.Done():
		return HumanWorkload{}, contract.CheckCancellation(ctx)
	case r := <-done:
		if err := contract.CheckCancellation(ctx); err != nil {
			return HumanWorkload{}, err
		}
		if r.err == nil {
			return r.value, nil
		}
		var known *contract.Error
		if errors.As(r.err, &known) && known != nil {
			return HumanWorkload{}, contract.NewError(known.Code, "")
		}
		switch {
		case errors.Is(r.err, context.Canceled):
			return HumanWorkload{}, contract.ErrCancelled
		case errors.Is(r.err, context.DeadlineExceeded):
			return HumanWorkload{}, contract.ErrDeadlineExceeded
		default:
			return HumanWorkload{}, contract.ErrUnavailable
		}
	}
}

func (x *Executions) humanEvidence(ctx context.Context, p *Principal, sessionDigest string, evidence any) (TaskAssignment, delegation.ExecutionEvidence, error) {
	v, err := x.humanWorkload(ctx, evidence)
	if err != nil {
		return TaskAssignment{}, delegation.ExecutionEvidence{}, err
	}
	if v.Actor.Kind != "human" || v.Actor.Subject != p.Identity().Subject || v.Actor.Issuer != p.Identity().Issuer || v.ClientID != p.ClientID() {
		return TaskAssignment{}, delegation.ExecutionEvidence{}, contract.ErrUnauthenticated
	}
	sender, err := binding.SecretDigest(v.SenderBinding)
	if err != nil {
		return TaskAssignment{}, delegation.ExecutionEvidence{}, err
	}
	a := TaskAssignment{Actor: v.Actor, ClientID: v.ClientID, Audience: v.Audience, WorkspaceID: v.WorkspaceID, WorkloadID: v.WorkloadID,
		ExecutionID: v.ExecutionID, Mode: v.Mode, AuthorityReference: v.AuthorityReference, ExpiresAt: v.ExpiresAt}
	reference := execution.Reference("human-session-assignment", sessionDigest, sender, strconv.FormatInt(v.ExpiresAt, 10))
	ev, err := x.evidence(a, reference)
	return a, ev, err
}
func (x *Executions) verifySource(ctx context.Context, c ExecutionCredential) (taskProof, error) {
	if err := contract.CheckCancellation(ctx); err != nil {
		return taskProof{}, err
	}
	if c.Kind == "agent" && x.agents != nil && c.Session == (SessionCredential{}) && c.Handle != "" {
		v, err := x.agents.Verify(ctx, agents.VerifyInput{Handle: c.Handle, WorkloadEvidence: c.WorkloadEvidence})
		if err != nil {
			return taskProof{}, err
		}
		a, ev, err := x.agentEvidence(v)
		if err != nil {
			return taskProof{}, err
		}
		return taskProof{a, ev, func(ctx context.Context, _ bool) error {
			fresh, err := x.agents.Recheck(ctx, v, c.WorkloadEvidence)
			if err != nil {
				return err
			}
			now, next, err := x.agentEvidence(fresh)
			if err != nil {
				return err
			}
			if next != ev || now.ExpiresAt != a.ExpiresAt {
				return contract.ErrUnauthenticated
			}
			return nil
		}}, nil
	}
	if c.Kind != "human" || x.human == nil || c.Handle != "" || c.Session.Handle == "" {
		return taskProof{}, contract.ErrUnauthenticated
	}
	session, workloadEvidence := c.Session, c.WorkloadEvidence
	// A provider refresh may replace tokens, but it preserves the session handle.
	sessionDigest, err := binding.SecretDigest(session.Handle)
	if err != nil {
		return taskProof{}, err
	}
	verifySession := func(ctx context.Context) (*Principal, error) {
		human, err := x.client.Authenticate(ctx, session)
		if err != nil {
			return nil, err
		}
		if err := contract.CheckCancellation(ctx); err != nil {
			return nil, err
		}
		if human == nil || human.Kind() != "human" || human.ClientID() != session.ClientID {
			return nil, contract.ErrUnauthenticated
		}
		return human, nil
	}
	human, err := verifySession(ctx)
	if err != nil {
		return taskProof{}, err
	}
	a, ev, err := x.humanEvidence(ctx, human, sessionDigest, workloadEvidence)
	if err != nil {
		return taskProof{}, err
	}
	auth := x.client.authentication
	if err = auth.CurrentHuman(ctx, human, a.WorkspaceID, false); err != nil {
		return taskProof{}, err
	}
	if err := contract.CheckCancellation(ctx); err != nil {
		return taskProof{}, err
	}
	return taskProof{a, ev, func(ctx context.Context, authorized bool) error {
		fresh, err := verifySession(ctx)
		if err != nil {
			return err
		}
		if fresh.Identity() != human.Identity() {
			return contract.ErrUnauthenticated
		}
		_, next, err := x.humanEvidence(ctx, fresh, sessionDigest, workloadEvidence)
		if err != nil {
			return err
		}
		if next != ev {
			return contract.ErrUnauthenticated
		}
		if err := auth.CurrentHuman(ctx, fresh, a.WorkspaceID, authorized); err != nil {
			return err
		}
		return contract.CheckCancellation(ctx)
	}}, nil
}
