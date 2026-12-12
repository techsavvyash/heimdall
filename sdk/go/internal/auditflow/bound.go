package auditflow

import (
	"context"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
	"github.com/techsavvyash/heimdall/sdk/go/internal/identity"
)

// BoundIdentity is produced only by the trusted session adapter. It contains
// neither the caller credential nor any provider token.
type BoundIdentity struct {
	AuthenticatedAt int64
	Principal       *identity.Principal
	Check           identity.SessionCheck
	Enterprise      *contract.EnterpriseEvidence
}

type BoundResolver func(ctx context.Context, handle, clientID string, activity bool) (BoundIdentity, error)

// EnableBoundSessions is called once before the SDK is returned to the application.
// Operator imports and maintenance use this same boundary.
func (a *Authentication) EnableBoundSessions(resolve BoundResolver) error {
	if a == nil || resolve == nil || a.resolveBinding != nil {
		return contract.ErrInvalidArgument
	}
	a.resolveBinding = resolve
	return nil
}

func (a *Authentication) VerifyClient(ctx context.Context, raw, clientID string) (*identity.Principal, error) {
	return a.verifier.VerifyClient(ctx, raw, clientID)
}

func (a *Authentication) verifiedClient(p *identity.Principal) string {
	if p.ClientID() != "" {
		return p.ClientID()
	}
	return a.clientID
}

func (a *Authentication) Authenticate(ctx context.Context, handle, clientID string, activity bool) (*identity.Principal, error) {
	if ctx == nil || a == nil || a.resolveBinding == nil {
		return nil, contract.ErrInvalidArgument
	}
	return a.verify(ctx, func(ctx context.Context) (*identity.Principal, error) {
		return a.resolveSession(ctx, handle, clientID, activity)
	})
}

func (a *Authentication) resolveSession(ctx context.Context, handle, clientID string, activity bool) (*identity.Principal, error) {
	session, err := a.resolveBinding(ctx, handle, clientID, activity)
	if err != nil {
		return nil, err
	}
	if session.Principal == nil || session.Principal.ClientID() != clientID || (a.clients != nil && !a.clients.Accepts(clientID, "human", "")) {
		return nil, contract.ErrUnauthenticated
	}
	p, err := a.verifier.BindSession(session.Principal, session.Check, session.AuthenticatedAt)
	if err != nil {
		return nil, err
	}
	if session.Enterprise != nil {
		p = identity.WithEnterpriseEvidence(p, *session.Enterprise)
	}
	return p, nil
}
