package delegation

import (
	"context"
	"slices"
	"strconv"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

func header(kind string, id string, issuedAt, expiresAt int64) stateHeader {
	return stateHeader{
		RecordReference: RecordReference{ID: id, Revision: 1},
		FormatVersion:   1, Kind: kind, IssuedAt: issuedAt, ExpiresAt: expiresAt,
	}
}

func receipt(record StateRecord) OperationReceipt {
	h := record.header()
	return OperationReceipt{Kind: h.Kind, RecordReference: h.RecordReference}
}

func (e *Engine) CreateGrant(ctx context.Context, scope Scope, command CreateGrant) (OperationReceipt, error) {
	if e.limits == nil {
		return OperationReceipt{}, contract.ErrForbidden
	}
	if err := validateCaller(command.Caller); err != nil {
		return OperationReceipt{}, err
	}
	targets, err := targetRefs(command.Targets)
	if err != nil || !identifier(command.GrantID, 128) || !positive(command.ExpiresAt) || !validActor(command.Recipient) {
		return OperationReceipt{}, contract.ErrInvalidArgument
	}
	caller := command.Caller
	if caller.Actor == command.Recipient || (caller.Execution != nil && caller.Execution.Mode == Instructed) {
		return OperationReceipt{}, contract.ErrForbidden
	}
	fields := append([]string{command.GrantID}, callerFields(caller)...)
	fields = append(fields, actorFields(command.Recipient)...)
	fields = append(fields, strconv.FormatInt(command.ExpiresAt, 10), strconv.FormatBool(command.AllowRedelegation))
	digest := operationDigest("create", targetFields(fields, targets))
	return e.write(ctx, scope, command.OperationID, digest, func(ctx context.Context, snapshot WriteSnapshot) (OperationReceipt, error) {
		issuedAt, err := e.now()
		if err != nil {
			return OperationReceipt{}, err
		}
		if command.ExpiresAt <= issuedAt || command.ExpiresAt-issuedAt > e.maxLifetime() {
			return OperationReceipt{}, contract.ErrForbidden
		}
		bound, state, err := e.issuingCaller(ctx, snapshot, scope, caller, targets, issuedAt, command.ExpiresAt)
		if err != nil {
			return OperationReceipt{}, err
		}
		ancestors := state.chain
		if len(ancestors) > 0 && (len(ancestors) >= e.limits.MaxDepth || !ancestors[0].AllowRedelegation ||
			slices.ContainsFunc(ancestors, func(grant *GrantRecord) bool { return grant.Grantor.Actor == command.Recipient })) {
			return OperationReceipt{}, contract.ErrForbidden
		}
		var grantor Participant
		if bound == nil {
			grantor, err = e.participant(ctx, scope, caller.Actor)
			if err != nil {
				return OperationReceipt{}, err
			}
		} else {
			grantor = bound.Executor
		}
		recipient, err := e.participant(ctx, scope, command.Recipient)
		if err != nil {
			return OperationReceipt{}, err
		}
		grant := &GrantRecord{
			stateHeader: header("grant", command.GrantID, issuedAt, command.ExpiresAt),
			Grantor:     grantor, Recipient: recipient, ClientID: caller.ClientID, Audience: caller.Audience,
			Targets: targets, AllowRedelegation: command.AllowRedelegation,
		}
		var executor *ExecutionEvidence
		if len(ancestors) > 0 {
			grant.Parent = &ancestors[0].RecordReference
			executor = caller.Execution
		}
		if bound != nil {
			grant.IssuerExecution = &bound.RecordReference
		}
		lineage := append([]*GrantRecord{grant}, ancestors...)
		for _, target := range targets {
			if err := e.requireDelegatedTarget(ctx, scope, lineage, executor, target); err != nil {
				return OperationReceipt{}, err
			}
		}
		if err := e.checkLiveDeadline(command.ExpiresAt); err != nil {
			return OperationReceipt{}, err
		}
		return receipt(grant), snapshot.Put(ctx, grant, 0, func() error { return e.checkLiveDeadline(command.ExpiresAt) })
	})
}

func (e *Engine) issuingCaller(ctx context.Context, snapshot Snapshot, scope Scope, caller Caller, targets []Target,
	now, expiresAt int64) (*ExecutionRecord, resolved, error) {
	if caller.Execution == nil {
		return nil, resolved{}, nil
	}
	bound, state, err := e.bound(ctx, snapshot, scope, *caller.Execution, now)
	if err != nil {
		return nil, resolved{}, err
	}
	if expiresAt > min(bound.ExpiresAt, state.deadline()) ||
		slices.ContainsFunc(targets, func(target Target) bool { return !slices.Contains(bound.Targets, target) }) {
		return nil, resolved{}, contract.ErrForbidden
	}
	if err := e.requireLiveIssuingAgent(ctx, bound.Evidence); err != nil {
		return nil, resolved{}, err
	}
	return bound, state, nil
}

func (e *Engine) RestrictGrant(ctx context.Context, scope Scope, command RestrictGrant) (OperationReceipt, error) {
	targets, err := targetRefs(command.Targets)
	if err != nil || !positive(command.ExpiresAt) {
		return OperationReceipt{}, contract.ErrInvalidArgument
	}
	fields := targetFields([]string{strconv.FormatInt(command.ExpiresAt, 10), strconv.FormatBool(command.AllowRedelegation)}, targets)
	return e.changeGrant(ctx, scope, command.RevokeGrant, "restrict", fields, func(grant *GrantRecord) error {
		if command.ExpiresAt <= grant.IssuedAt || command.ExpiresAt > grant.ExpiresAt ||
			(command.AllowRedelegation && !grant.AllowRedelegation) ||
			slices.ContainsFunc(targets, func(target Target) bool { return !slices.Contains(grant.Targets, target) }) {
			return contract.ErrForbidden
		}
		grant.ExpiresAt, grant.AllowRedelegation, grant.Targets = command.ExpiresAt, command.AllowRedelegation, targets
		return nil
	})
}

func (e *Engine) RevokeGrant(ctx context.Context, scope Scope, command RevokeGrant) (OperationReceipt, error) {
	return e.changeGrant(ctx, scope, command, "revoke", nil, func(grant *GrantRecord) error {
		grant.Revoked = true
		return nil
	})
}

func (e *Engine) changeGrant(ctx context.Context, scope Scope, command RevokeGrant, tag string, fields []string,
	change func(*GrantRecord) error) (OperationReceipt, error) {
	if e.limits == nil {
		return OperationReceipt{}, contract.ErrForbidden
	}
	if err := validateCaller(command.Caller); err != nil {
		return OperationReceipt{}, err
	}
	if !identifier(command.GrantID, 128) || !positive(command.ExpectedRevision) {
		return OperationReceipt{}, contract.ErrInvalidArgument
	}
	caller := command.Caller
	parts := append([]string{command.GrantID}, callerFields(caller)...)
	parts = append(parts, strconv.FormatInt(command.ExpectedRevision, 10))
	digest := operationDigest(tag, append(parts, fields...))
	return e.write(ctx, scope, command.OperationID, digest, func(ctx context.Context, snapshot WriteSnapshot) (OperationReceipt, error) {
		grant, err := snapshot.Grant(ctx, command.GrantID)
		if err != nil {
			return OperationReceipt{}, err
		}
		if grant == nil || grant.Audience != caller.Audience || grant.Grantor.Actor != caller.Actor {
			return OperationReceipt{}, contract.ErrForbidden
		}
		checkDeadline, err := e.checkGrantManager(ctx, snapshot, scope, caller, grant)
		if err != nil {
			return OperationReceipt{}, err
		}
		if grant.Revision != command.ExpectedRevision || grant.Revoked {
			return OperationReceipt{}, contract.ErrConflict
		}
		if !positive(grant.Revision + 1) {
			return OperationReceipt{}, contract.ErrUnavailable
		}
		revised := *grant
		if err := change(&revised); err != nil {
			return OperationReceipt{}, err
		}
		revised.Revision++
		return receipt(&revised), snapshot.Put(ctx, &revised, command.ExpectedRevision, checkDeadline)
	})
}

func (e *Engine) checkGrantManager(ctx context.Context, snapshot Snapshot, scope Scope, caller Caller, grant *GrantRecord) (func() error, error) {
	if grant.IssuerExecution == nil {
		if caller.Execution != nil || caller.Actor.Kind == "agent" || grant.Parent != nil {
			return nil, contract.ErrForbidden
		}
		return nil, e.recheckParticipant(ctx, scope, grant.Grantor)
	}
	if caller.Execution == nil || caller.Execution.ExecutionID != grant.IssuerExecution.ID {
		return nil, contract.ErrForbidden
	}
	now, err := e.now()
	if err != nil {
		return nil, err
	}
	bound, state, err := e.bound(ctx, snapshot, scope, *caller.Execution, now)
	if err != nil {
		return nil, err
	}
	if err := e.requireIssuingExecution(ctx, snapshot, issuerOfGrant(grant)); err != nil {
		return nil, err
	}
	deadline := min(bound.ExpiresAt, state.deadline())
	if now >= deadline {
		return nil, contract.ErrForbidden
	}
	return func() error { return e.checkLiveDeadline(deadline) }, nil
}

func (e *Engine) AuthorizeInstruction(ctx context.Context, scope Scope, command AuthorizeInstruction) (OperationReceipt, error) {
	if err := validateCaller(command.Caller); err != nil {
		return OperationReceipt{}, err
	}
	if !identifier(command.InstructionID, 128) || !positive(command.ExpiresAt) ||
		!validActor(command.Executor) || !validTarget(command.Target) {
		return OperationReceipt{}, contract.ErrInvalidArgument
	}
	caller := command.Caller
	if caller.Actor.Subject == command.Executor.Subject || (caller.Execution != nil && caller.Execution.Mode != Independent) {
		return OperationReceipt{}, contract.ErrForbidden
	}
	fields := append([]string{command.InstructionID}, callerFields(caller)...)
	fields = append(fields, actorFields(command.Executor)...)
	fields = append(fields, targetKey(command.Target), strconv.FormatInt(command.ExpiresAt, 10))
	digest := operationDigest("authorize", fields)
	return e.write(ctx, scope, command.OperationID, digest, func(ctx context.Context, snapshot WriteSnapshot) (OperationReceipt, error) {
		issuedAt, err := e.now()
		if err != nil {
			return OperationReceipt{}, err
		}
		if command.ExpiresAt <= issuedAt || command.ExpiresAt-issuedAt > e.maxLifetime() {
			return OperationReceipt{}, contract.ErrForbidden
		}
		bound, _, err := e.issuingCaller(ctx, snapshot, scope, caller, []Target{command.Target}, issuedAt, command.ExpiresAt)
		if err != nil {
			return OperationReceipt{}, err
		}
		var initiator Participant
		if bound == nil {
			initiator, err = e.participant(ctx, scope, caller.Actor)
			if err != nil {
				return OperationReceipt{}, err
			}
		} else {
			initiator = bound.Executor
		}
		executor, err := e.participant(ctx, scope, command.Executor)
		if err != nil {
			return OperationReceipt{}, err
		}
		instruction := &InstructionRecord{
			stateHeader: header("instruction", command.InstructionID, issuedAt, command.ExpiresAt),
			Initiator:   initiator, Executor: executor, ClientID: caller.ClientID, Audience: caller.Audience, Target: command.Target,
		}
		if bound != nil {
			instruction.IssuerExecution = &bound.RecordReference
		}
		if err := e.request(ctx, scope, instruction, true); err != nil {
			return OperationReceipt{}, err
		}
		if err := e.checkLiveDeadline(command.ExpiresAt); err != nil {
			return OperationReceipt{}, err
		}
		return receipt(instruction), snapshot.Put(ctx, instruction, 0, func() error { return e.checkLiveDeadline(command.ExpiresAt) })
	})
}

func (e *Engine) BindExecution(ctx context.Context, scope Scope, command BindExecution) (OperationReceipt, error) {
	targets, err := targetRefs(command.Targets)
	if err != nil || !validEvidence(command.Evidence) || !positive(command.ExpiresAt) {
		return OperationReceipt{}, contract.ErrInvalidArgument
	}
	evidence := command.Evidence
	fields := append(evidenceFields(evidence), strconv.FormatInt(command.ExpiresAt, 10))
	digest := operationDigest("bind", targetFields(fields, targets))
	return e.write(ctx, scope, command.OperationID, digest, func(ctx context.Context, snapshot WriteSnapshot) (OperationReceipt, error) {
		issuedAt, err := e.now()
		if err != nil {
			return OperationReceipt{}, err
		}
		state, err := e.resolve(ctx, snapshot, scope, evidence, issuedAt)
		if err != nil {
			return OperationReceipt{}, err
		}
		expiresAt := min(command.ExpiresAt, issuedAt+e.maxLifetime())
		if expiresAt <= issuedAt || command.ExpiresAt > state.deadline() {
			return OperationReceipt{}, contract.ErrForbidden
		}
		for _, target := range targets {
			if err := e.exercise(ctx, scope, evidence, state, target); err != nil {
				return OperationReceipt{}, err
			}
		}
		if err := e.checkLiveDeadline(expiresAt); err != nil {
			return OperationReceipt{}, err
		}
		record := &ExecutionRecord{
			stateHeader: header("execution", evidence.ExecutionID, issuedAt, expiresAt),
			Evidence:    evidence, Executor: state.executor, Authority: state.authority, Initiator: state.initiator(),
			Reference: state.reference(), Targets: targets,
		}
		return receipt(record), snapshot.Put(ctx, record, 0, func() error { return e.checkLiveDeadline(expiresAt) })
	})
}

func (e *Engine) write(ctx context.Context, scope Scope, operationID string, digest string,
	action func(context.Context, WriteSnapshot) (OperationReceipt, error)) (OperationReceipt, error) {
	if !validScope(scope) || !identifier(operationID, 128) {
		return OperationReceipt{}, contract.ErrInvalidArgument
	}
	if err := contract.CheckCancellation(ctx); err != nil {
		return OperationReceipt{}, err
	}
	return e.store.Write(ctx, scope, operationID, digest, action)
}
