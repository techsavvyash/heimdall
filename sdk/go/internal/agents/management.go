package agents

import (
	"context"
	"encoding/json"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

func (r *Runtime) authorize(ctx context.Context, operation string, input ManagementInput, target OperationTarget) (fields, error) {
	if !visible(input.Actor, 4096) || !identifier(input.OperationID) ||
		(target.AgentSubject != "" && !logicalSubject(target.AgentSubject)) ||
		(target.CredentialID != "" && !identifier(target.CredentialID)) ||
		(target.ProviderSubject != "" && !providerSubject(target.ProviderSubject)) ||
		(target.KeyID != "" && !identifier(target.KeyID)) {
		return nil, contract.ErrInvalidArgument
	}
	_, err := trusted(ctx, func(bounded context.Context) (struct{}, error) {
		target.OperationID = input.OperationID
		return struct{}{}, r.options.Authorize(bounded, input.Actor, "auth.agents."+operation, target, input.ActorEvidence)
	})
	if err != nil {
		return nil, err
	}
	return fields{"actor": input.Actor, "operationId": input.OperationID}, nil
}

func (r *Runtime) manage(
	ctx context.Context, request, intent, additions fields, check func() error,
) (Receipt, error) {
	request["op"] = "replay"
	request["intent"] = intent
	response, err := r.store.apply(ctx, request)
	if err != nil {
		return Receipt{}, err
	}
	var replay struct {
		Receipt
		Found *bool `json:"found"`
	}
	if json.Unmarshal(response, &replay) != nil {
		return Receipt{}, contract.ErrUnavailable
	}
	if replay.Found == nil || *replay.Found {
		return requireReceipt(replay.Receipt)
	}
	if check != nil {
		if err := check(); err != nil {
			return Receipt{}, err
		}
	}
	request["op"] = "manage"
	request["managementClientId"] = r.options.Clients[0]
	request["managementAudience"] = r.options.Zitadel.Audience
	for key, value := range additions {
		request[key] = value
	}
	return r.receipt(ctx, request)
}

func (r *Runtime) receipt(ctx context.Context, request fields) (Receipt, error) {
	receipt, err := load[Receipt](ctx, r.store, request)
	if err != nil {
		return Receipt{}, err
	}
	return requireReceipt(receipt)
}

func (r *Runtime) Register(ctx context.Context, input ManagementInput) (Receipt, error) {
	fields, err := r.authorize(ctx, string(RegisterOperation), input, OperationTarget{})
	if err != nil {
		return Receipt{}, err
	}
	return r.manage(ctx, fields, map[string]any{"action": RegisterOperation},
		map[string]any{"agentSubject": "heimdall_agent_" + freshID()}, nil)
}

func (r *Runtime) attach(ctx context.Context, action Operation, input CredentialRegistration, previousID string) (Receipt, error) {
	if !logicalSubject(input.AgentSubject) || !providerSubject(input.ProviderSubject) || !identifier(input.KeyID) {
		return Receipt{}, contract.ErrInvalidArgument
	}
	request, err := r.authorize(ctx, string(action), input.ManagementInput, OperationTarget{
		AgentSubject: input.AgentSubject, CredentialID: previousID, ProviderSubject: input.ProviderSubject, KeyID: input.KeyID,
	})
	if err != nil {
		return Receipt{}, err
	}
	workload, err := trusted(ctx, func(bounded context.Context) (WorkloadRegistration, error) {
		return r.options.Workload.VerifyRegistration(bounded, input.WorkloadEvidence)
	})
	if err != nil {
		return Receipt{}, err
	}
	if err := r.validateWorkload(workload); err != nil {
		return Receipt{}, err
	}
	if err := r.checkSpiffe(ctx, workload.SpiffeID, input.WorkloadEvidence, ""); err != nil {
		return Receipt{}, err
	}
	machine, err := contract.EncodeIdentity(r.options.Scope.Issuer, input.ProviderSubject)
	if err != nil {
		return Receipt{}, err
	}
	intent := fields{
		"action": action, "agentSubject": input.AgentSubject, "providerSubject": input.ProviderSubject,
		"keyId": input.KeyID, "providerOrganization": r.options.Zitadel.OrganizationID, "clientId": workload.ClientID, "audience": workload.Audience, "workloadId": workload.WorkloadID,
	}
	if previousID != "" {
		intent["previousId"] = previousID
	}
	if workload.SpiffeID != "" {
		intent["spiffeId"] = workload.SpiffeID
	}
	return r.manage(ctx, request, intent, fields{"credentialId": freshID(), "machineDigest": digest(machine)}, func() error {
		_, err := r.provider.checkRegistration(ctx, input.ProviderSubject, input.KeyID)
		return err
	})
}

func (r *Runtime) AddCredential(ctx context.Context, input CredentialRegistration) (Receipt, error) {
	return r.attach(ctx, AddCredentialOperation, input, "")
}

func (r *Runtime) RotateCredential(ctx context.Context, input RotationInput) (Receipt, error) {
	if !identifier(input.PreviousID) {
		return Receipt{}, contract.ErrInvalidArgument
	}
	return r.attach(ctx, RotateCredentialOperation, input.CredentialRegistration, input.PreviousID)
}

func (r *Runtime) RevokeCredential(ctx context.Context, input CredentialTarget) (Receipt, error) {
	if !logicalSubject(input.AgentSubject) || !identifier(input.CredentialID) {
		return Receipt{}, contract.ErrInvalidArgument
	}
	request, err := r.authorize(ctx, string(RevokeCredentialOperation), input.ManagementInput, OperationTarget{AgentSubject: input.AgentSubject, CredentialID: input.CredentialID})
	if err != nil {
		return Receipt{}, err
	}
	return r.manage(ctx, request, fields{"action": RevokeCredentialOperation,
		"agentSubject": input.AgentSubject, "credentialId": input.CredentialID}, nil, nil)
}

func (r *Runtime) Disable(ctx context.Context, input AgentTarget) (Receipt, error) {
	if !logicalSubject(input.AgentSubject) {
		return Receipt{}, contract.ErrInvalidArgument
	}
	request, err := r.authorize(ctx, string(DisableOperation), input.ManagementInput, OperationTarget{AgentSubject: input.AgentSubject})
	if err != nil {
		return Receipt{}, err
	}
	return r.manage(ctx, request, fields{"action": DisableOperation, "agentSubject": input.AgentSubject}, nil, nil)
}

func (r *Runtime) Status(ctx context.Context, input ManagementInput) (Receipt, error) {
	request, err := r.authorize(ctx, "status", input, OperationTarget{})
	if err != nil {
		return Receipt{}, err
	}
	request["op"] = "status"
	return r.receipt(ctx, request)
}

type cleanupTarget struct{ CredentialID, ProviderSubject, Outcome string }

func (r *Runtime) RetryCleanup(ctx context.Context, input ManagementInput) (Receipt, error) {
	request, err := r.authorize(ctx, "retryCleanup", input, OperationTarget{})
	if err != nil {
		return Receipt{}, err
	}
	request["op"] = "cleanupTargets"
	result, err := load[struct{ Targets []cleanupTarget }](ctx, r.store, request)
	if err != nil {
		return Receipt{}, err
	}
	if result.Targets == nil || len(result.Targets) > 16 {
		return Receipt{}, contract.ErrUnavailable
	}
	for _, target := range result.Targets {
		if !identifier(target.CredentialID) || !providerSubject(target.ProviderSubject) ||
			(target.Outcome != "pending" && target.Outcome != "unknown") {
			return Receipt{}, contract.ErrUnavailable
		}
	}
	for _, target := range result.Targets {
		r.cleanTarget(ctx, input.OperationID, target)
		if err := contract.CheckCancellation(ctx); err != nil {
			return Receipt{}, err
		}
	}
	return r.receipt(ctx, fields{"op": "status", "operationId": input.OperationID})
}

func (r *Runtime) cleanTarget(ctx context.Context, operationID string, target cleanupTarget) {
	disabled, err := r.provider.isDisabled(ctx, target.ProviderSubject)
	if err != nil {
		return
	}
	request := fields{"operationId": operationID, "credentialId": target.CredentialID}
	if !disabled {
		if target.Outcome == "unknown" {
			return
		}
		request["op"] = "claimCleanup"
		claim, err := load[struct{ Updated bool }](ctx, r.store, request)
		if err != nil || !claim.Updated {
			return
		}
		if err := r.provider.deactivate(ctx, target.ProviderSubject); err != nil {
			return
		}
		disabled, err = r.provider.isDisabled(ctx, target.ProviderSubject)
		if err != nil || !disabled {
			return
		}
	}
	request["op"] = "confirmCleanup"
	_, _ = r.store.apply(ctx, request)
}
