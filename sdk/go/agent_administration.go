package heimdall

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"time"

	"github.com/techsavvyash/heimdall/sdk/go/internal/agents"
	"github.com/techsavvyash/heimdall/sdk/go/internal/auditflow"
	"github.com/techsavvyash/heimdall/sdk/go/internal/binding"
	"github.com/techsavvyash/heimdall/sdk/go/internal/configuration"
	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

type AgentWorkloadRegistration = agents.WorkloadRegistration
type AgentWorkloadInvocation = agents.WorkloadInvocation
type AgentWorkloadVerifier = agents.WorkloadVerifier
type AgentSpiffeBinding = agents.SpiffeBinding
type AgentSpiffeProof = agents.SpiffeProof
type AgentExecutionMode = agents.ExecutionMode

const (
	AgentIndependent = agents.Independent
	AgentDelegated   = agents.Delegated
	AgentInstructed  = agents.Instructed
)

type AgentOperationTarget = agents.OperationTarget

type AgentOptions struct {
	OrganizationID       string
	ManagementCredential func(context.Context) (string, error)
	RequireKeyExpiry     bool
	Workload             AgentWorkloadVerifier
	Spiffe               *AgentSpiffeBinding
	Authorize            func(context.Context, Identity, string, AgentOperationTarget) (bool, error)
}

type AgentOperationInput struct{ OperationID string }

type AgentTargetInput struct {
	AgentOperationInput
	AgentSubject string
}

type AgentCredentialInput struct {
	AgentTargetInput
	CredentialID string
}

type AgentRegistrationInput struct {
	AgentTargetInput
	ProviderSubject, KeyID string
	WorkloadEvidence       any
}

type AgentRotationInput struct {
	AgentRegistrationInput
	PreviousID string
}

type AgentBeginInput struct{ WorkloadEvidence any }
type AgentChallenge = agents.BeginResult
type AgentIssueInput = agents.IssueInput
type IssuedAgentCredential = agents.IssueResult

type AgentStatus struct {
	agents.Receipt
	Status string `json:"status"`
}

type Agents struct {
	auth          *auditflow.Authentication
	cfg           configuration.Config
	policyVersion string
	runtime       *agents.Runtime
}

type agentAdminDecision struct{ id, permission, targetDigest string }

type agentManagementProof struct {
	manager  *Agents
	actor    *Principal
	decision *agentAdminDecision
}

var agentPermissions = map[string]string{
	"auth.agents.register":         "agents.register",
	"auth.agents.addCredential":    "agents.add_credential",
	"auth.agents.rotateCredential": "agents.rotate_credential",
	"auth.agents.revokeCredential": "agents.revoke_credential",
	"auth.agents.disable":          "agents.disable",
	"auth.agents.status":           "agents.status",
	"auth.agents.retryCleanup":     "agents.retry_cleanup",
}

func newAgents(ctx context.Context, c *Client, cfg configuration.Config, opts Options, profile string, clients []string, options AgentOptions) (*Agents, error) {
	if ctx == nil || c == nil || c.authentication == nil || opts.Storage.BoundSessions == nil ||
		options.Authorize == nil || options.Workload == nil || options.ManagementCredential == nil ||
		opts.Credentials.ClientSecret == nil {
		return nil, ErrInvalidArgument
	}
	secret, err := auditflow.LoadCredential(ctx, opts.Credentials.ClientSecret)
	if err != nil {
		return nil, err
	}
	a := &Agents{auth: c.authentication, cfg: cfg, policyVersion: opts.PolicyVersion}
	runtime, err := agents.NewRuntime(ctx, agents.Options{
		Scope: agents.Scope{ProductID: cfg.ProductID, Environment: cfg.Environment, Issuer: cfg.Issuer},
		DB:    opts.Storage.BoundSessions.DB, Clients: clients, Workload: options.Workload, Spiffe: options.Spiffe,
		Zitadel: agents.ZitadelOptions{
			OrganizationID: options.OrganizationID, RequireKeyExpiry: options.RequireKeyExpiry,
			Audience: cfg.Audience, TransportProfile: profile,
			ManagementCredential: func(ctx context.Context) (string, error) {
				return auditflow.LoadCredential(ctx, options.ManagementCredential)
			},
			Introspection: agents.IntrospectionCredentials{ClientID: cfg.ClientID, ClientSecret: secret},
		},
		Authorize: func(ctx context.Context, actorRef, action string, target agents.OperationTarget, evidence any) error {
			proof, ok := evidence.(*agentManagementProof)
			if !ok || proof == nil || proof.manager != a || !a.auth.Owns(proof.actor) {
				return ErrUnauthenticated
			}
			actor := proof.actor.Identity()
			reference, err := contract.EncodeIdentity(actor.Issuer, actor.Subject)
			if err != nil || reference != actorRef {
				return ErrUnauthenticated
			}
			permission, ok := agentPermissions[action]
			if !ok {
				return ErrForbidden
			}
			digest := agentOperationDigest(cfg, permission, target)
			var decisionID string
			allowed, err := a.auth.CheckAgentPermission(ctx, proof.actor, permission, cfg.OpenFGA.ModelID, cfg.ManifestVersion, digest,
				func(ctx context.Context, decision string) (bool, error) {
					decisionID = decision
					if _, bound := proof.actor.Execution(); bound || proof.actor.Kind() != "human" || proof.actor.ClientID() == "" {
						return false, nil
					}
					return options.Authorize(ctx, actor, permission, target)
				})
			if err != nil {
				return err
			}
			if !allowed || decisionID == "" {
				return ErrForbidden
			}
			proof.decision = &agentAdminDecision{id: decisionID, permission: permission, targetDigest: digest}
			return nil
		},
	})
	if err != nil {
		return nil, err
	}
	a.runtime = runtime
	return a, nil
}

func agentReference(fields ...any) string {
	// The arguments are already validated identifiers and integer revisions.
	input, _ := json.Marshal(fields)
	sum := sha256.Sum256(input)
	return hex.EncodeToString(sum[:])
}

func agentOperationDigest(cfg configuration.Config, permission string, target AgentOperationTarget) string {
	return agentReference("heimdall.agent.operation.v1", cfg.ProductID, cfg.Environment, cfg.Issuer,
		permission, target.OperationID, target.AgentSubject, target.CredentialID, target.ProviderSubject, target.KeyID)
}

func agentEventID() string {
	var random [16]byte
	rand.Read(random[:])
	return hex.EncodeToString(random[:])
}

func (a *Agents) baseEvent(action, requestID string, started int64) map[string]any {
	return map[string]any{
		"schemaVersion": float64(1), "eventId": agentEventID(), "eventVersion": float64(1),
		"occurredAt": float64(started), "recordedAt": float64(max(time.Now().UnixMilli(), started)),
		"productId": a.cfg.ProductID, "environment": a.cfg.Environment, "tenantId": nil,
		"source": "sdk", "sdkVersion": contract.SDKVersion, "attributes": map[string]any{},
		"action": action, "requestId": requestID, "policyVersion": a.policyVersion,
	}
}

func agentFailure(err error) contract.Code {
	if err == nil {
		return ""
	}
	var safe *contract.Error
	if errors.As(err, &safe) {
		return safe.Code
	}
	return contract.Unavailable
}

func (a *Agents) recordManagement(proof *agentManagementProof, operationID string, started int64, result agents.Receipt, failure error) error {
	decision := proof.decision
	if decision == nil {
		return nil
	}
	event := a.baseEvent(decision.permission, decision.targetDigest, started)
	id := proof.actor.Identity()
	event["eventType"] = "heimdall.policy.completed"
	event["actor"] = map[string]any{"kind": "user", "issuer": id.Issuer, "subject": id.Subject, "clientId": proof.actor.ClientID()}
	resultDigest := decision.targetDigest
	if failure == nil {
		resultDigest = agentReference("heimdall.agent.result.v1", decision.targetDigest, string(result.Action), result.AgentSubject,
			result.CredentialID, result.Revision, result.ProviderCleanup)
	}
	event["target"] = map[string]any{"type": "agent_operation", "id": resultDigest}
	event["operationId"], event["decisionId"], event["permission"] = operationID, decision.id, decision.permission
	event["modelId"], event["manifestVersion"] = a.cfg.OpenFGA.ModelID, float64(a.cfg.ManifestVersion)
	event["outcome"] = "succeeded"
	code := agentFailure(failure)
	reason := code
	if reason == "" && decision.permission == "agents.retry_cleanup" && result.ProviderCleanup == "unknown" {
		reason = contract.OutcomeUnknown
	}
	if reason != "" {
		event["outcome"], event["reasonCode"] = "failed", string(reason)
	}
	if err := a.auth.CommitAgentAudit(event); err != nil {
		if code == contract.OutcomeUnknown {
			return failure
		}
		return contract.NewError(contract.AuditUnavailable, operationID)
	}
	return nil
}

func (a *Agents) manage(
	ctx context.Context, actor *Principal, input AgentOperationInput,
	apply func(context.Context, agents.ManagementInput) (agents.Receipt, error),
) (AgentStatus, error) {
	if a == nil || a.auth == nil || a.runtime == nil || ctx == nil {
		return AgentStatus{}, ErrInvalidArgument
	}
	if !a.auth.Owns(actor) {
		return AgentStatus{}, ErrUnauthenticated
	}
	started := time.Now().UnixMilli()
	id := actor.Identity()
	encoded, err := contract.EncodeIdentity(id.Issuer, id.Subject)
	if err != nil {
		return AgentStatus{}, err
	}
	proof := &agentManagementProof{manager: a, actor: actor}
	receipt, failure := apply(ctx, agents.ManagementInput{
		Actor: encoded, OperationID: input.OperationID, ActorEvidence: proof,
	})
	if err := a.recordManagement(proof, input.OperationID, started, receipt, failure); err != nil {
		return AgentStatus{}, err
	}
	if failure != nil {
		return AgentStatus{}, failure
	}
	return AgentStatus{Receipt: receipt, Status: "confirmed"}, nil
}

func (a *Agents) Register(ctx context.Context, actor *Principal, input AgentOperationInput) (AgentStatus, error) {
	return a.manage(ctx, actor, input, func(ctx context.Context, management agents.ManagementInput) (agents.Receipt, error) {
		return a.runtime.Register(ctx, management)
	})
}

func agentRegistration(input AgentRegistrationInput, management agents.ManagementInput) agents.CredentialRegistration {
	return agents.CredentialRegistration{
		AgentTarget:     agents.AgentTarget{ManagementInput: management, AgentSubject: input.AgentSubject},
		ProviderSubject: input.ProviderSubject, KeyID: input.KeyID, WorkloadEvidence: input.WorkloadEvidence,
	}
}

func (a *Agents) AddCredential(ctx context.Context, actor *Principal, input AgentRegistrationInput) (AgentStatus, error) {
	return a.manage(ctx, actor, input.AgentOperationInput, func(ctx context.Context, management agents.ManagementInput) (agents.Receipt, error) {
		return a.runtime.AddCredential(ctx, agentRegistration(input, management))
	})
}

func (a *Agents) RotateCredential(ctx context.Context, actor *Principal, input AgentRotationInput) (AgentStatus, error) {
	return a.manage(ctx, actor, input.AgentOperationInput, func(ctx context.Context, management agents.ManagementInput) (agents.Receipt, error) {
		return a.runtime.RotateCredential(ctx, agents.RotationInput{
			CredentialRegistration: agentRegistration(input.AgentRegistrationInput, management),
			PreviousID:             input.PreviousID,
		})
	})
}

func (a *Agents) RevokeCredential(ctx context.Context, actor *Principal, input AgentCredentialInput) (AgentStatus, error) {
	return a.manage(ctx, actor, input.AgentOperationInput, func(ctx context.Context, management agents.ManagementInput) (agents.Receipt, error) {
		return a.runtime.RevokeCredential(ctx, agents.CredentialTarget{
			AgentTarget:  agents.AgentTarget{ManagementInput: management, AgentSubject: input.AgentSubject},
			CredentialID: input.CredentialID,
		})
	})
}

func (a *Agents) Disable(ctx context.Context, actor *Principal, input AgentTargetInput) (AgentStatus, error) {
	return a.manage(ctx, actor, input.AgentOperationInput, func(ctx context.Context, management agents.ManagementInput) (agents.Receipt, error) {
		return a.runtime.Disable(ctx, agents.AgentTarget{ManagementInput: management, AgentSubject: input.AgentSubject})
	})
}

func (a *Agents) Status(ctx context.Context, actor *Principal, input AgentOperationInput) (AgentStatus, error) {
	return a.manage(ctx, actor, input, func(ctx context.Context, management agents.ManagementInput) (agents.Receipt, error) {
		return a.runtime.Status(ctx, management)
	})
}

func (a *Agents) RetryCleanup(ctx context.Context, actor *Principal, input AgentOperationInput) (AgentStatus, error) {
	return a.manage(ctx, actor, input, func(ctx context.Context, management agents.ManagementInput) (agents.Receipt, error) {
		return a.runtime.RetryCleanup(ctx, management)
	})
}

func (a *Agents) recordLogin(action string, started int64, association string, failure error) error {
	if association == "" {
		association = agentEventID()
	}
	correlation := agentReference("heimdall.agent.login.v1", a.cfg.ProductID, a.cfg.Environment, a.cfg.Issuer, association)
	event := a.baseEvent(action, correlation, started)
	event["eventType"], event["outcome"] = "heimdall.agent_login.completed", "succeeded"
	event["actor"] = map[string]any{"kind": "unknown"}
	event["target"] = map[string]any{"type": "agent_login", "id": correlation}
	if failure != nil {
		code := agentFailure(failure)
		event["eventType"] = "heimdall.authentication.completed"
		event["reasonCode"], event["outcome"] = string(code), "unavailable"
		switch code {
		case contract.InvalidArgument:
			event["outcome"] = "invalid"
		case contract.Cancelled:
			event["outcome"] = "cancelled"
		case contract.Forbidden, contract.Unauthenticated:
			event["outcome"] = "deny"
		}
	}
	return a.auth.CommitAgentAudit(event)
}

func (a *Agents) Begin(ctx context.Context, input AgentBeginInput) (AgentChallenge, error) {
	if a == nil || a.auth == nil || a.runtime == nil || ctx == nil {
		return AgentChallenge{}, ErrInvalidArgument
	}
	started := time.Now().UnixMilli()
	result, failure := a.runtime.Begin(ctx, input.WorkloadEvidence)
	if err := a.recordLogin("agents.begin", started, result.AssertionID, failure); err != nil {
		return AgentChallenge{}, err
	}
	return result, failure
}

func (a *Agents) Issue(ctx context.Context, input AgentIssueInput) (IssuedAgentCredential, error) {
	if a == nil || a.auth == nil || a.runtime == nil || ctx == nil {
		return IssuedAgentCredential{}, ErrInvalidArgument
	}
	started := time.Now().UnixMilli()
	association, failure := binding.SecretDigest(input.Flow)
	var result IssuedAgentCredential
	if failure == nil {
		result, failure = a.runtime.Issue(ctx, input)
	}
	if err := a.recordLogin("agents.issue", started, association, failure); err != nil {
		return IssuedAgentCredential{}, err
	}
	return result, failure
}
