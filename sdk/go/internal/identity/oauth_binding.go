package identity

import (
	"context"
	"slices"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

// OAuthContext is the public, non-secret part of a resource grant. Its client
// and scopes are independent of those of the local sign-in session.
type OAuthContext struct {
	Issuer, Resource, ClientID, WorkspaceID string
	GrantedScopes                           []string
}

type OAuthBinding struct {
	Context     OAuthContext
	Permissions map[string]string
	ExpiresAt   int64
	Recheck     func(context.Context) error
}

func IsOAuth(p *Principal) bool { return p != nil && p.oauth != nil }

func (p *Principal) OAuth() (OAuthContext, bool) {
	if !IsOAuth(p) {
		return OAuthContext{}, false
	}
	c := p.oauth.Context
	c.GrantedScopes = slices.Clone(c.GrantedScopes)
	return c, true
}

func OAuthAllows(p *Principal, tenant, permission string) bool {
	if !IsOAuth(p) || p.oauth.Context.WorkspaceID != tenant || permission == "" {
		return false
	}
	scope, ok := p.oauth.Permissions[permission]
	return ok && slices.Contains(p.oauth.Context.GrantedScopes, scope)
}

// BindOAuth attenuates a fresh, verifier-owned session. The new principal can
// never outlive either credential or shed its second check.
func (v *IdentityVerifier) BindOAuth(session *Principal, grant OAuthBinding) (*Principal, error) {
	if !v.Owns(session) || !IsSessionBound(session) || session.kind != "human" || session.execution != nil ||
		IsOAuth(session) || grant.Recheck == nil || grant.ExpiresAt <= v.now().UnixMilli() {
		return nil, contract.ErrUnauthenticated
	}
	p := *session
	p.expiresAt = min(session.expiresAt, grant.ExpiresAt)
	p.oauth = &grant
	p.sessionCheck = func(ctx context.Context, workspace string, authorized bool) error {
		if workspace == "" || grant.Context.WorkspaceID != workspace {
			return contract.ErrForbidden
		}
		if err := grant.Recheck(ctx); err != nil {
			return err
		}
		return session.sessionCheck(ctx, workspace, authorized)
	}
	return &p, nil
}
