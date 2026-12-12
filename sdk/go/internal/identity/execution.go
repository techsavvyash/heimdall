package identity

import (
	"context"
	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
	"github.com/techsavvyash/heimdall/sdk/go/internal/execution"
)

// ExecutionContext is a copy of the verified identities and selected mode.
// No proof or credential is returned to the application.
type ExecutionContext struct {
	WorkspaceID, Mode string
	Authority         execution.Person
	Initiator         *execution.Person
}
type BusinessTarget struct{ Permission, ResourceType, ResourceID string }
type ExecutionIdentity struct {
	Actor     execution.Person
	ClientID  string
	Context   ExecutionContext
	ExpiresAt int64
	Audit     map[string]any
	Check     SessionCheck
	Allows    func(context.Context, BusinessTarget) (bool, error)
	// Evidence is private server state, never returned by Principal.Execution.
	Evidence any
}

func (p *Principal) Execution() (ExecutionContext, bool) {
	if p == nil || p.execution == nil {
		return ExecutionContext{}, false
	}
	c := p.execution.Context
	if c.Initiator != nil {
		v := *c.Initiator
		c.Initiator = &v
	}
	return c, true
}
func ExecutionOf(p *Principal) *ExecutionIdentity {
	if p == nil {
		return nil
	}
	return p.execution
}

func (v *IdentityVerifier) BindExecution(task ExecutionIdentity) (*Principal, error) {
	now := v.now().UnixMilli()
	s := execution.Scope{Issuer: v.config.Issuer}
	if !s.Matches(task.Actor) || !contract.ValidClientID(task.ClientID) || task.ExpiresAt <= now || task.ExpiresAt > 9007199254740991 || task.Check == nil || task.Allows == nil || task.Audit == nil {
		return nil, contract.ErrUnauthenticated
	}
	return &Principal{identity: Identity{Issuer: task.Actor.Issuer, Subject: task.Actor.Subject}, product: v.config.ProductID, environment: v.config.Environment, policy: v.config.PolicyVersion, validatedAt: now, expiresAt: task.ExpiresAt, owner: v, kind: task.Actor.Kind, clientID: task.ClientID, sessionCheck: task.Check, execution: &task}, nil
}
