package delegation

import (
	"context"
	"slices"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

func (e *Engine) participant(ctx context.Context, scope Scope, actor ActorRef) (Participant, error) {
	if err := contract.CheckCancellation(ctx); err != nil {
		return Participant{}, err
	}
	generation, err := e.live.Eligibility(ctx, scope, actor)
	if err != nil {
		return Participant{}, err
	}
	if err := contract.CheckCancellation(ctx); err != nil {
		return Participant{}, err
	}
	if generation == 0 {
		return Participant{}, contract.ErrForbidden
	}
	if !positive(generation) {
		return Participant{}, contract.ErrUnavailable
	}
	return Participant{Actor: actor, Generation: generation}, nil
}

func (e *Engine) recheckParticipant(ctx context.Context, scope Scope, previous Participant) error {
	current, err := e.participant(ctx, scope, previous.Actor)
	if err != nil {
		return err
	}
	if current.Generation != previous.Generation {
		return contract.ErrForbidden
	}
	return nil
}

func (e *Engine) requireAuthority(ctx context.Context, scope Scope, check AuthorityCheck) error {
	if err := contract.CheckCancellation(ctx); err != nil {
		return err
	}
	allowed, err := e.live.Check(ctx, scope, check)
	if err != nil {
		return err
	}
	if err := contract.CheckCancellation(ctx); err != nil {
		return err
	}
	if !allowed {
		return contract.ErrForbidden
	}
	return nil
}

func (e *Engine) activeChain(ctx context.Context, snapshot Snapshot, scope Scope, leafID, audience string, now int64) ([]*GrantRecord, error) {
	chain := make([]*GrantRecord, 0, e.limits.MaxDepth)
	participants := make(map[ActorRef]bool)
	visited := make(map[string]bool)
	for id := leafID; id != ""; {
		if len(chain) >= e.limits.MaxDepth || visited[id] {
			return nil, contract.ErrForbidden
		}
		visited[id] = true
		grant, err := snapshot.Grant(ctx, id)
		if err != nil {
			return nil, err
		}
		if grant == nil || grant.Audience != audience || grant.Revoked || now < grant.IssuedAt || grant.ExpiresAt <= now {
			return nil, contract.ErrForbidden
		}
		if len(chain) == 0 {
			if err := e.recheckParticipant(ctx, scope, grant.Recipient); err != nil {
				return nil, err
			}
			participants[grant.Recipient.Actor] = true
		} else {
			child := chain[len(chain)-1]
			if child.Parent == nil || grant.Revision < child.Parent.Revision || !grant.AllowRedelegation ||
				child.Grantor != grant.Recipient {
				return nil, contract.ErrForbidden
			}
		}
		if participants[grant.Grantor.Actor] {
			return nil, contract.ErrForbidden
		}
		participants[grant.Grantor.Actor] = true
		if err := e.recheckParticipant(ctx, scope, grant.Grantor); err != nil {
			return nil, err
		}
		chain = append(chain, grant)
		if grant.Parent == nil {
			break
		}
		id = grant.Parent.ID
	}
	return chain, nil
}

func lineageDeadline(chain []*GrantRecord) int64 {
	deadline := maxSafeInteger
	for _, grant := range chain {
		deadline = min(deadline, grant.ExpiresAt)
	}
	return deadline
}

func (e *Engine) requireDelegatedTarget(ctx context.Context, scope Scope, chain []*GrantRecord, execution *ExecutionEvidence, target Target) error {
	root := chain[len(chain)-1]
	for _, grant := range chain {
		if !slices.Contains(grant.Targets, target) {
			return contract.ErrForbidden
		}
		if err := e.requireAuthority(ctx, scope, AuthorityCheck{
			Purpose: "delegate", Actor: grant.Grantor.Actor, Subject: grant.Grantor.Actor,
			Authority: root.Grantor.Actor, Recipient: &grant.Recipient.Actor, ClientID: grant.ClientID,
			Audience: grant.Audience, Target: target,
		}); err != nil {
			return err
		}
	}
	exercise := AuthorityCheck{
		Purpose: "exercise", Actor: root.Grantor.Actor, Subject: root.Grantor.Actor,
		Authority: root.Grantor.Actor, ClientID: root.ClientID, Audience: root.Audience, Target: target,
	}
	if err := e.requireAuthority(ctx, scope, exercise); err != nil || execution == nil {
		return err
	}
	exercise.Actor = execution.Executor
	exercise.ClientID = execution.ClientID
	return e.requireAuthority(ctx, scope, exercise)
}
