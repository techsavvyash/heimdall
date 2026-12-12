package heimdall

import (
	"context"
	"errors"
	"strconv"
	"sync/atomic"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
	"github.com/techsavvyash/heimdall/sdk/go/internal/delegation"
	"github.com/techsavvyash/heimdall/sdk/go/internal/execution"
	"github.com/techsavvyash/heimdall/sdk/go/internal/identity"
)

func verifiedTaskContext(p taskProof) map[string]any {
	a := p.assignment
	result := map[string]any{
		"mode": a.Mode, "workspaceId": a.WorkspaceID, "clientId": a.ClientID,
		"executionDigest": p.evidence.ProofDigest, "workloadDigest": execution.Reference("workload", a.WorkloadID, a.SpiffeID),
	}
	if a.CredentialID != "" {
		result["credentialDigest"] = execution.Reference("credential", a.CredentialID)
	}
	return result
}
func bindingActor(p taskProof) map[string]any {
	a := p.assignment
	meta := verifiedTaskContext(p)
	if a.AuthorityReference != "" {
		domain := "grant"
		if a.Mode == "instructed" {
			domain = "instruction"
		}
		meta["authorityReferenceDigest"] = execution.Reference(domain, a.AuthorityReference)
	}
	kind := "user"
	if a.Actor.Kind == "agent" {
		kind = "agent"
	}
	return map[string]any{"kind": kind, "subject": a.Actor.Subject, "issuer": a.Actor.Issuer, "assignment": meta}
}
func taskAudit(p taskProof, c delegation.ExecutionContext) map[string]any {

	ref := func(v delegation.ActorRef) map[string]any {
		return map[string]any{"kind": v.Kind, "subject": v.Subject}
	}
	lineage := make([]any, len(c.GrantLineage))
	for i, r := range c.GrantLineage {
		lineage[i] = execution.Reference("grant", r.ID, strconv.FormatInt(r.Revision, 10))
	}
	result := verifiedTaskContext(p)
	result["authority"], result["lineage"] = ref(c.Authority), lineage
	if c.Initiator != nil {
		result["initiator"] = ref(*c.Initiator)
	}
	if c.InstructionID != "" {
		result["instructionDigest"] = execution.Reference("instruction", c.InstructionID)
	}
	return result
}
func (x *Executions) identity(ctx context.Context, scope delegation.Scope, p taskProof) (identity.ExecutionIdentity, error) {
	current, err := x.engine.VerifyExecution(ctx, scope, p.evidence)
	if err != nil {
		return identity.ExecutionIdentity{}, err
	}
	a := p.assignment
	details := identity.ExecutionContext{WorkspaceID: scope.WorkspaceID, Mode: string(current.Mode), Authority: execution.Person(current.Authority)}
	if current.Initiator != nil {
		v := execution.Person(*current.Initiator)
		details.Initiator = &v
	}
	return identity.ExecutionIdentity{Actor: a.Actor, ClientID: a.ClientID, Context: details, ExpiresAt: min(current.ExpiresAt, a.ExpiresAt), Evidence: p.evidence,
		Audit: taskAudit(p, current),
		Check: func(ctx context.Context, workspaceID string, authorized bool) error {
			if workspaceID != scope.WorkspaceID {
				return contract.ErrForbidden
			}
			if err := p.current(ctx, authorized); err != nil {
				return err
			}
			verified, err := x.engine.VerifyExecution(ctx, scope, p.evidence)
			if err != nil {
				return err
			}
			return execution.CheckTaskContext(ctx, current, verified)
		},
		Allows: func(ctx context.Context, target identity.BusinessTarget) (bool, error) {
			verified, err := x.engine.CheckExecution(ctx, scope, p.evidence, delegation.Target(target))
			if err == nil {
				err = execution.CheckTaskContext(ctx, current, verified)
			}
			if errors.Is(err, contract.ErrForbidden) {
				return false, nil
			}
			return err == nil, err
		},
	}, nil
}
func (x *Executions) scopeFor(p taskProof) delegation.Scope {
	return delegation.Scope{ProductID: x.scope.ProductID, Environment: x.scope.Environment, WorkspaceID: p.assignment.WorkspaceID}
}

// Authenticate returns an SDK-owned actor. Every business operation rechecks the
// credential, execution, live membership and permissions inside its audit boundary.
func (x *Executions) Authenticate(ctx context.Context, credential ExecutionCredential) (*Principal, error) {
	if ctx == nil || x == nil || x.client == nil {
		return nil, ErrInvalidArgument
	}
	return x.client.authentication.VerifyExecution(ctx, func(ctx context.Context) (identity.ExecutionIdentity, error) {
		p, err := x.verifySource(ctx, credential)
		if err != nil {
			return identity.ExecutionIdentity{}, err
		}
		return x.identity(ctx, x.scopeFor(p), p)
	})
}

// Cancellation can win while the binding write is in flight. Claim the dispatch
// before the engine call so the caller always has a stable key for reconciliation.
type taskWrite struct {
	state   atomic.Int32
	receipt atomic.Pointer[ExecutionReceipt]
}

const (
	taskPending int32 = iota
	taskWriting
	taskRejected
	taskAbandoned
)

func (x *Executions) bind(ctx context.Context, p taskProof, operation string, write *taskWrite) (task identity.ExecutionIdentity, err error) {
	scope := x.scopeFor(p)
	finish, err := x.client.authentication.BindTask(scope.WorkspaceID, p.evidence.ProofDigest, operation, x.modelID, x.version, bindingActor(p))
	if err != nil {
		return task, err
	}
	defer func() {
		if e := finish(err); e != nil {
			err = e
		}
	}()
	policy, err := x.resolve(ctx, p.assignment)
	if err != nil {
		return task, err
	}
	if policy.ExpiresAt > p.assignment.ExpiresAt {
		return task, ErrForbidden
	}
	targets := append([]TaskTarget(nil), policy.Targets...)
	if err = p.current(ctx, false); err != nil {
		return task, err
	}
	if err = contract.CheckCancellation(ctx); err != nil {
		return task, err
	}
	if !write.state.CompareAndSwap(taskPending, taskWriting) {
		return task, contract.ErrCancelled
	}
	receipt, err := x.engine.BindExecution(ctx, scope, delegation.BindExecution{OperationID: operation, Evidence: p.evidence, ExpiresAt: policy.ExpiresAt, Targets: targets})
	if err != nil {
		if !errors.Is(err, contract.ErrOutcomeUnknown) {
			write.state.Store(taskRejected)
		}
		return task, err
	}
	write.receipt.Store(&receipt)
	task, err = x.identity(ctx, scope, p)
	if err != nil {
		return task, err
	}
	if err = p.current(ctx, false); err != nil {
		return task, err
	}
	return task, contract.CheckCancellation(ctx)
}

// Bind freezes the task approved by the trusted resolver. Retry an unknown
// outcome with the same credential, task parameters and operation ID.
func (x *Executions) Bind(ctx context.Context, credential ExecutionCredential, input BindExecutionInput) (ExecutionReceipt, error) {
	if ctx == nil || x == nil || x.client == nil || !tenantID.MatchString(input.OperationID) {
		return ExecutionReceipt{}, ErrInvalidArgument
	}
	var write taskWrite
	_, err := x.client.authentication.VerifyExecution(ctx, func(ctx context.Context) (identity.ExecutionIdentity, error) {
		p, err := x.verifySource(ctx, credential)
		if err != nil {
			return identity.ExecutionIdentity{}, err
		}
		return x.bind(ctx, p, input.OperationID, &write)
	})
	if err != nil {
		if !write.state.CompareAndSwap(taskPending, taskAbandoned) && write.state.Load() == taskWriting || errors.Is(err, contract.ErrOutcomeUnknown) {
			return ExecutionReceipt{}, contract.NewError(contract.OutcomeUnknown, input.OperationID)
		}
		return ExecutionReceipt{}, err
	}
	receipt := write.receipt.Load()
	if receipt == nil {
		return ExecutionReceipt{}, contract.NewError(contract.OutcomeUnknown, input.OperationID)
	}
	return *receipt, nil
}
