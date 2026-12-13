package heimdall

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"sync"
	"time"

	"github.com/techsavvyash/heimdall/sdk/go/internal/configuration"
	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
	"github.com/techsavvyash/heimdall/sdk/go/internal/delegation"
	"github.com/techsavvyash/heimdall/sdk/go/internal/identity"
)

type HandoffActor = delegation.ActorRef
type HandoffTarget = delegation.Target
type HandoffReceipt = delegation.OperationReceipt

type CreateDelegationInput struct {
	OperationID, GrantID string
	Recipient            HandoffActor
	Targets              []HandoffTarget
	ExpiresAt            int64
	AllowRedelegation    bool
}

type RestrictDelegationInput struct {
	OperationID, GrantID string
	ExpectedRevision     int64
	Targets              []HandoffTarget
	ExpiresAt            int64
	AllowRedelegation    bool
}

type RevokeDelegationInput struct {
	OperationID, GrantID string
	ExpectedRevision     int64
}

type AuthorizeInstructionInput struct {
	OperationID, InstructionID string
	Executor                   HandoffActor
	Target                     HandoffTarget
	ExpiresAt                  int64
}

type handoffs struct {
	engine        *delegation.Engine
	cfg           configuration.Config
	policyVersion string
	append        func(context.Context, map[string]any) (AuditReceipt, error)
	check         func(context.Context, *Principal, string, string, string, int, func(context.Context) (bool, error)) (bool, error)
}

type Delegations struct {
	runtime *handoffs
	scope   delegation.Scope
}

type Instructions struct {
	runtime *handoffs
	scope   delegation.Scope
}

func newHandoffs(c *Client, cfg configuration.Config, opts Options, engine *delegation.Engine) *handoffs {
	return &handoffs{engine: engine, cfg: cfg, policyVersion: opts.PolicyVersion, append: opts.Storage.AppendAudit, check: c.authentication.CheckHandoff}
}

func (h *handoffs) delegations(workspaceID string) *Delegations {
	if h == nil {
		return nil
	}
	return &Delegations{runtime: h, scope: h.scope(workspaceID)}
}

func (h *handoffs) instructions(workspaceID string) *Instructions {
	if h == nil {
		return nil
	}
	return &Instructions{runtime: h, scope: h.scope(workspaceID)}
}

func (h *handoffs) scope(workspaceID string) delegation.Scope {
	return delegation.Scope{ProductID: h.cfg.ProductID, Environment: h.cfg.Environment, WorkspaceID: workspaceID}
}

func (d *Delegations) Create(ctx context.Context, actor *Principal, input CreateDelegationInput) (HandoffReceipt, error) {
	if d == nil {
		return HandoffReceipt{}, ErrInvalidArgument
	}
	command := delegation.CreateGrant{OperationID: input.OperationID, GrantID: input.GrantID, Recipient: input.Recipient,
		Targets: slices.Clone(input.Targets), ExpiresAt: input.ExpiresAt, AllowRedelegation: input.AllowRedelegation}
	return d.runtime.run(ctx, actor, d.scope, handoffOperation{"delegation.create", "delegation", input.GrantID, input.OperationID},
		func(operation context.Context, caller delegation.Caller) (HandoffReceipt, error) {
			command.Caller = caller
			return d.runtime.engine.CreateGrant(operation, d.scope, command)
		})
}

func (d *Delegations) Restrict(ctx context.Context, actor *Principal, input RestrictDelegationInput) (HandoffReceipt, error) {
	if d == nil {
		return HandoffReceipt{}, ErrInvalidArgument
	}
	command := delegation.RestrictGrant{
		RevokeGrant: delegation.RevokeGrant{OperationID: input.OperationID, GrantID: input.GrantID, ExpectedRevision: input.ExpectedRevision},
		Targets:     slices.Clone(input.Targets), ExpiresAt: input.ExpiresAt, AllowRedelegation: input.AllowRedelegation}
	return d.runtime.run(ctx, actor, d.scope, handoffOperation{"delegation.restrict", "delegation", input.GrantID, input.OperationID},
		func(operation context.Context, caller delegation.Caller) (HandoffReceipt, error) {
			command.Caller = caller
			return d.runtime.engine.RestrictGrant(operation, d.scope, command)
		})
}

func (d *Delegations) Revoke(ctx context.Context, actor *Principal, input RevokeDelegationInput) (HandoffReceipt, error) {
	if d == nil {
		return HandoffReceipt{}, ErrInvalidArgument
	}
	return d.runtime.run(ctx, actor, d.scope, handoffOperation{"delegation.revoke", "delegation", input.GrantID, input.OperationID},
		func(operation context.Context, caller delegation.Caller) (HandoffReceipt, error) {
			return d.runtime.engine.RevokeGrant(operation, d.scope, delegation.RevokeGrant{
				Caller: caller, OperationID: input.OperationID, GrantID: input.GrantID, ExpectedRevision: input.ExpectedRevision})
		})
}

func (i *Instructions) Authorize(ctx context.Context, actor *Principal, input AuthorizeInstructionInput) (HandoffReceipt, error) {
	if i == nil {
		return HandoffReceipt{}, ErrInvalidArgument
	}
	return i.runtime.run(ctx, actor, i.scope, handoffOperation{"instruction.authorize", "instruction", input.InstructionID, input.OperationID},
		func(operation context.Context, caller delegation.Caller) (HandoffReceipt, error) {
			return i.runtime.engine.AuthorizeInstruction(operation, i.scope, delegation.AuthorizeInstruction{
				Caller: caller, OperationID: input.OperationID, InstructionID: input.InstructionID,
				Executor: input.Executor, Target: input.Target, ExpiresAt: input.ExpiresAt})
		})
}

func (h *handoffs) caller(actor *Principal, workspaceID string) (delegation.Caller, error) {
	if actor == nil {
		return delegation.Caller{}, ErrUnauthenticated
	}
	id := actor.Identity()
	kind := actor.Kind()
	caller := delegation.Caller{
		Actor:    delegation.ActorRef{Kind: kind, Issuer: id.Issuer, Subject: id.Subject},
		ClientID: actor.ClientID(), Audience: h.cfg.Audience,
	}
	if id.Issuer != h.cfg.Issuer || !contract.ValidClientID(caller.ClientID) {
		return delegation.Caller{}, ErrUnauthenticated
	}
	task := identity.ExecutionOf(actor)
	if task == nil {
		if kind != "human" {
			return delegation.Caller{}, ErrUnauthenticated
		}
		return caller, nil
	}
	evidence, ok := any(task.Evidence).(delegation.ExecutionEvidence)
	if !ok {
		return delegation.Caller{}, ErrUnauthenticated
	}
	if task.Context.WorkspaceID != workspaceID || task.Context.Mode != string(evidence.Mode) {
		return delegation.Caller{}, ErrForbidden
	}
	caller.Execution = &evidence
	return caller, nil
}

type handoffOperation struct{ action, recordType, recordID, operationID string }
type handoffResult struct {
	receipt HandoffReceipt
	err     error
}

// The decision timeout can return while the local write is waiting for its
// acknowledgement. Do not read callback state or report a denial across that race.
type handoffEvaluation struct {
	mu               sync.Mutex
	started, stopped bool
	finished         chan handoffResult
}

func (e *handoffEvaluation) start() bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.stopped || e.started {
		return false
	}
	e.started = true
	return true
}

func (e *handoffEvaluation) stop() (handoffResult, bool) {
	e.mu.Lock()
	e.stopped = true
	started := e.started
	e.mu.Unlock()
	if !started {
		return handoffResult{}, false
	}
	timer := time.NewTimer(5 * time.Second)
	defer timer.Stop()
	select {
	case result := <-e.finished:
		return result, true
	case <-timer.C:
		return handoffResult{err: ErrOutcomeUnknown}, true
	}
}

func (h *handoffs) run(ctx context.Context, actor *Principal, scope delegation.Scope, operation handoffOperation,
	apply func(context.Context, delegation.Caller) (HandoffReceipt, error)) (HandoffReceipt, error) {
	if h == nil || ctx == nil || !tenantID.MatchString(scope.WorkspaceID) {
		return HandoffReceipt{}, ErrInvalidArgument
	}
	if err := contract.CheckCancellation(ctx); err != nil {
		return HandoffReceipt{}, err
	}
	evaluation := handoffEvaluation{finished: make(chan handoffResult, 1)}
	allowed, decisionErr := h.check(ctx, actor, scope.WorkspaceID, operation.action, h.cfg.OpenFGA.ModelID, h.cfg.ManifestVersion,
		func(operationCtx context.Context) (bool, error) {
			if err := contract.CheckCancellation(operationCtx); err != nil {
				return false, err
			}
			if !tenantID.MatchString(operation.operationID) || !tenantID.MatchString(operation.recordID) {
				return false, ErrInvalidArgument
			}
			caller, err := h.caller(actor, scope.WorkspaceID)
			if err != nil {
				return false, err
			}
			if !evaluation.start() {
				return false, ErrCancelled
			}
			result, err := apply(operationCtx, caller)
			evaluation.finished <- handoffResult{receipt: result, err: err}
			return err == nil, err
		})
	result, started := evaluation.stop()
	if !started {
		if decisionErr != nil {
			return HandoffReceipt{}, decisionErr
		}
		return HandoffReceipt{}, ErrForbidden
	}
	uncertain := contract.NewError(contract.OutcomeUnknown, operation.operationID)
	succeeded := result.err == nil
	unknown := errors.Is(result.err, ErrOutcomeUnknown)
	if err := h.audit(ctx, actor, scope, operation, result.err); err != nil {
		if succeeded || unknown {
			return HandoffReceipt{}, uncertain
		}
		return HandoffReceipt{}, err
	}
	if unknown || succeeded && (decisionErr != nil || !allowed || ctx.Err() != nil) {
		return HandoffReceipt{}, uncertain
	}
	if decisionErr != nil {
		return HandoffReceipt{}, decisionErr
	}
	if result.err != nil {
		return HandoffReceipt{}, result.err
	}
	return result.receipt, nil
}

func (h *handoffs) audit(ctx context.Context, actor *Principal, scope delegation.Scope, operation handoffOperation, failure error) error {
	actorIdentity := actor.Identity()
	who := map[string]any{"kind": "user", "issuer": actorIdentity.Issuer, "subject": actorIdentity.Subject}
	if actor.Kind() == "agent" {
		who["kind"] = "agent"
	}
	if task := identity.ExecutionOf(actor); task != nil {
		who["execution"] = task.Audit
	} else {
		who["clientId"] = actor.ClientID()
	}
	at := float64(time.Now().UnixMilli())
	event := map[string]any{
		"schemaVersion": float64(1), "eventId": onboardingID(), "eventType": "heimdall.policy.completed", "eventVersion": float64(1),
		"occurredAt": at, "recordedAt": at, "productId": scope.ProductID, "environment": scope.Environment, "tenantId": scope.WorkspaceID,
		"actor": who, "target": map[string]any{"type": operation.recordType, "id": operation.recordID},
		"action": operation.action, "outcome": "succeeded", "requestId": onboardingID(), "source": "sdk", "sdkVersion": contract.SDKVersion,
		"attributes": map[string]any{}, "operationId": operation.operationID, "modelId": h.cfg.OpenFGA.ModelID,
		"manifestVersion": float64(h.cfg.ManifestVersion), "policyVersion": h.policyVersion,
	}
	if failure != nil {
		code := contract.Unavailable
		var domain *contract.Error
		if errors.As(failure, &domain) && domain != nil {
			code = contract.NewError(domain.Code, "").Code
		}
		event["outcome"], event["reasonCode"] = "failed", string(code)
	}
	if err := contract.ValidateAuditShape(event); err != nil {
		return ErrAuditUnavailable
	}
	raw, err := json.Marshal(event)
	if err != nil {
		return ErrAuditUnavailable
	}
	var typed contract.AuditEvent
	var copy map[string]any
	if json.Unmarshal(raw, &typed) != nil || contract.ValidateAuditEvent(typed, "sdk", nil) != nil || json.Unmarshal(raw, &copy) != nil {
		return ErrAuditUnavailable
	}
	digest, err := contract.AuditDigest(copy)
	if err != nil {
		return ErrAuditUnavailable
	}
	finalize, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	confirmed := make(chan error, 1)
	expected := AuditReceipt{ProductID: scope.ProductID, Environment: scope.Environment, EventID: event["eventId"].(string), RecordedAt: int64(at), PayloadDigest: digest}
	go func() {
		receipt, err := h.append(finalize, copy)
		if err == nil {
			err = contract.ValidateAuditReceipt(expected, receipt)
		}
		confirmed <- err
	}()
	select {
	case err := <-confirmed:
		if err == nil && finalize.Err() == nil {
			return nil
		}
	case <-finalize.Done():
	}
	return ErrAuditUnavailable
}
