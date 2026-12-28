package auditflow

import (
	"context"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
	"github.com/techsavvyash/heimdall/sdk/go/internal/identity"
)

type OAuthAuthorization struct {
	Handle, SessionClientID, SessionSubject string
	Grant                                   identity.OAuthBinding
}

// AuthenticateOAuth records a single result for the entire proof. An invalid
// link must not leave a successful authentication receipt for a session alone.
func (a *Authentication) AuthenticateOAuth(ctx context.Context, resolve func(context.Context) (OAuthAuthorization, error)) (*identity.Principal, error) {
	if a == nil || ctx == nil || resolve == nil || a.clients == nil || a.resolveBinding == nil {
		return nil, contract.ErrInvalidArgument
	}
	return a.verify(ctx, func(op context.Context) (*identity.Principal, error) {
		proof, err := resolve(op)
		if err != nil {
			return nil, err
		}
		session, err := a.resolveSession(op, proof.Handle, proof.SessionClientID, false)
		if err != nil {
			return nil, err
		}
		if session.Identity().Subject != proof.SessionSubject {
			return nil, contract.ErrUnauthenticated
		}
		return a.verifier.BindOAuth(session, proof.Grant)
	})
}
