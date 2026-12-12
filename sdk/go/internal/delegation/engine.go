package delegation

import (
	"context"
	"slices"
	"time"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

type Engine struct {
	store        Store
	live         LiveAuthority
	limits       *Limits
	clock        func() int64
	issuingAgent func(context.Context, ExecutionEvidence) (bool, error)
}

func NewEngine(store Store, live LiveAuthority, options EngineOptions) (*Engine, error) {
	if store == nil || live == nil {
		return nil, contract.ErrInvalidArgument
	}
	engine := &Engine{store: store, live: live, clock: options.Now, issuingAgent: options.IssuingAgent}
	if engine.clock == nil {
		engine.clock = func() int64 { return time.Now().UnixMilli() }
	}
	if options.Delegation != nil {
		limits := *options.Delegation
		if !validLimits(limits) {
			return nil, contract.ErrInvalidArgument
		}
		engine.limits = &limits
	}
	return engine, nil
}

type resolved struct {
	executor    Participant
	authority   ActorRef
	chain       []*GrantRecord
	instruction *InstructionRecord
}

func (r resolved) reference() *RecordReference {
	if len(r.chain) > 0 {
		return &r.chain[0].RecordReference
	}
	if r.instruction != nil {
		return &r.instruction.RecordReference
	}
	return nil
}

func (r resolved) initiator() *ActorRef {
	if r.instruction == nil {
		return nil
	}
	return &r.instruction.Initiator.Actor
}

func (r resolved) deadline() int64 {
	if r.instruction != nil {
		return r.instruction.ExpiresAt
	}
	return lineageDeadline(r.chain)
}

func (e *Engine) VerifyExecution(ctx context.Context, scope Scope, evidence ExecutionEvidence) (ExecutionContext, error) {
	return e.verify(ctx, scope, evidence, nil)
}

func (e *Engine) CheckExecution(ctx context.Context, scope Scope, evidence ExecutionEvidence, target Target) (ExecutionContext, error) {
	if !validTarget(target) {
		return ExecutionContext{}, contract.ErrInvalidArgument
	}
	return e.verify(ctx, scope, evidence, &target)
}

func (e *Engine) verify(ctx context.Context, scope Scope, evidence ExecutionEvidence, target *Target) (ExecutionContext, error) {
	if !validScope(scope) || !validEvidence(evidence) {
		return ExecutionContext{}, contract.ErrInvalidArgument
	}
	var result ExecutionContext
	err := e.store.Read(ctx, scope, func(ctx context.Context, snapshot Snapshot) error {
		now, err := e.now()
		if err != nil {
			return err
		}
		record, state, err := e.bound(ctx, snapshot, scope, evidence, now)
		if err != nil {
			return err
		}
		effect := target
		if effect == nil && state.instruction != nil {
			effect = &state.instruction.Target
		}
		if effect != nil {
			if !slices.Contains(record.Targets, *effect) {
				return contract.ErrForbidden
			}
			if err := e.exercise(ctx, scope, evidence, state, *effect); err != nil {
				return err
			}
		}
		if err := contract.CheckCancellation(ctx); err != nil {
			return err
		}
		expires := min(record.ExpiresAt, state.deadline())
		if err := e.checkLiveDeadline(expires); err != nil {
			return err
		}
		result = ExecutionContext{
			ExecutionID: record.ID, Mode: evidence.Mode, Actor: evidence.Executor, Authority: record.Authority,
			Initiator: record.Initiator, ClientID: evidence.ClientID, Audience: evidence.Audience,
			ExpiresAt: expires, GrantLineage: make([]RecordReference, 0, len(state.chain)),
		}
		for _, grant := range state.chain {
			result.GrantLineage = append(result.GrantLineage, grant.RecordReference)
		}
		if state.instruction != nil {
			result.InstructionID = state.instruction.ID
		}
		return nil
	})
	if err != nil {
		return ExecutionContext{}, err
	}
	if err := e.checkLiveDeadline(result.ExpiresAt); err != nil {
		return ExecutionContext{}, err
	}
	return result, nil
}

func (e *Engine) bound(ctx context.Context, snapshot Snapshot, scope Scope, evidence ExecutionEvidence,
	now int64) (*ExecutionRecord, resolved, error) {
	if err := contract.CheckCancellation(ctx); err != nil {
		return nil, resolved{}, err
	}
	record, err := snapshot.Execution(ctx, evidence.ExecutionID)
	if err != nil {
		return nil, resolved{}, err
	}
	if record == nil || record.Evidence != evidence || record.IssuedAt > now || record.ExpiresAt <= now {
		return nil, resolved{}, contract.ErrForbidden
	}
	state, err := e.resolve(ctx, snapshot, scope, evidence, now)
	if err != nil {
		return nil, resolved{}, err
	}
	reference, initiator := state.reference(), state.initiator()
	if state.executor.Generation != record.Executor.Generation || state.authority != record.Authority ||
		(reference == nil) != (record.Reference == nil) ||
		(reference != nil && (record.Reference.ID != reference.ID || record.Reference.Revision > reference.Revision)) ||
		(initiator == nil) != (record.Initiator == nil) ||
		(initiator != nil && *initiator != *record.Initiator) {
		return nil, resolved{}, contract.ErrForbidden
	}
	return record, state, nil
}

func (e *Engine) resolve(ctx context.Context, snapshot Snapshot, scope Scope, evidence ExecutionEvidence, now int64) (resolved, error) {
	switch evidence.Mode {
	case Delegated:
		if e.limits == nil {
			return resolved{}, contract.ErrForbidden
		}
		chain, err := e.activeChain(ctx, snapshot, scope, evidence.AuthorityID, evidence.Audience, now)
		if err != nil {
			return resolved{}, err
		}
		executor := chain[0].Recipient
		if executor.Actor != evidence.Executor {
			return resolved{}, contract.ErrForbidden
		}
		return resolved{executor: executor, authority: chain[len(chain)-1].Grantor.Actor, chain: chain}, nil
	case Instructed:
		instruction, err := snapshot.Instruction(ctx, evidence.AuthorityID)
		if err != nil {
			return resolved{}, err
		}
		if instruction == nil || now < instruction.IssuedAt || instruction.ExpiresAt <= now ||
			evidence.Audience != instruction.Audience || evidence.Executor != instruction.Executor.Actor {
			return resolved{}, contract.ErrForbidden
		}
		if instruction.Initiator.Actor.Subject == instruction.Executor.Actor.Subject {
			return resolved{}, contract.ErrUnavailable
		}
		if err := e.recheckParticipant(ctx, scope, instruction.Initiator); err != nil {
			return resolved{}, err
		}
		if err := e.recheckParticipant(ctx, scope, instruction.Executor); err != nil {
			return resolved{}, err
		}
		if err := e.requireIssuingExecution(ctx, snapshot, issuerOfInstruction(instruction)); err != nil {
			return resolved{}, err
		}
		return resolved{executor: instruction.Executor, authority: evidence.Executor, instruction: instruction}, nil
	default:
		executor, err := e.participant(ctx, scope, evidence.Executor)
		if err != nil {
			return resolved{}, err
		}
		return resolved{executor: executor, authority: evidence.Executor}, nil
	}
}

func (e *Engine) exercise(ctx context.Context, scope Scope, evidence ExecutionEvidence, state resolved, target Target) error {
	if evidence.Mode == Delegated {
		return e.requireDelegatedTarget(ctx, scope, state.chain, &evidence, target)
	}
	check := AuthorityCheck{
		Purpose: "exercise", Actor: evidence.Executor, Subject: evidence.Executor, Authority: evidence.Executor,
		ClientID: evidence.ClientID, Audience: evidence.Audience, Target: target,
	}
	if state.instruction != nil {
		if target != state.instruction.Target {
			return contract.ErrForbidden
		}
		if err := e.request(ctx, scope, state.instruction, false); err != nil {
			return err
		}
		initiator := state.instruction.Initiator.Actor
		check.Initiator = &initiator
	} else {
		independent := check
		independent.Purpose = "independent"
		if err := e.requireAuthority(ctx, scope, independent); err != nil {
			return err
		}
	}
	return e.requireAuthority(ctx, scope, check)
}

func (e *Engine) request(ctx context.Context, scope Scope, instruction *InstructionRecord, issuing bool) error {
	check := AuthorityCheck{
		Actor: instruction.Initiator.Actor, Subject: instruction.Initiator.Actor,
		ClientID: instruction.ClientID, Audience: instruction.Audience, Target: instruction.Target,
	}
	if instruction.IssuerExecution != nil {
		ownTask := check
		ownTask.Purpose, ownTask.Authority = "independent", instruction.Initiator.Actor
		if err := e.requireAuthority(ctx, scope, ownTask); err != nil {
			return err
		}
		if issuing && instruction.Initiator.Actor.Kind == "agent" {
			ownTask.Purpose = "exercise"
			if err := e.requireAuthority(ctx, scope, ownTask); err != nil {
				return err
			}
		}
	}
	check.Purpose, check.Authority, check.Recipient = "request", instruction.Executor.Actor, &instruction.Executor.Actor
	return e.requireAuthority(ctx, scope, check)
}

func (e *Engine) now() (int64, error) {
	now := e.clock()
	if !positive(now) {
		return 0, contract.ErrUnavailable
	}
	return now, nil
}

func (e *Engine) maxLifetime() int64 {
	if e.limits == nil {
		return maxSafeInteger
	}
	return e.limits.MaxLifetimeMS
}

func (e *Engine) checkLiveDeadline(deadline int64) error {
	now, err := e.now()
	if err != nil {
		return err
	}
	if now >= deadline {
		return contract.ErrForbidden
	}
	return nil
}
