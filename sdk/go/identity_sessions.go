package heimdall

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"slices"

	"github.com/techsavvyash/heimdall/sdk/go/internal/auditflow"
	"github.com/techsavvyash/heimdall/sdk/go/internal/binding"
	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
	"github.com/techsavvyash/heimdall/sdk/go/internal/identity"
	"github.com/techsavvyash/heimdall/sdk/go/internal/sessionsv06"
	"github.com/techsavvyash/heimdall/sdk/go/internal/signin"
)

type SessionCredential struct {
	ClientID string `json:"clientId"`
	Handle   string `json:"handle"`
}
type IssuedSession struct {
	SessionCredential
	SessionID string `json:"sessionId"`
	ExpiresAt int64  `json:"expiresAt"`
}
type AuthenticateOptions struct {
	// Activity is a server-side classification. Only a permitted operation renews idle time.
	Activity bool
}

func (c *Client) Authenticate(ctx context.Context, credential SessionCredential, options ...AuthenticateOptions) (*Principal, error) {
	if ctx == nil || c == nil || c.bound == nil || len(options) > 1 {
		return nil, ErrInvalidArgument
	}
	return c.authentication.Authenticate(ctx, credential.Handle, credential.ClientID, len(options) == 1 && options[0].Activity)
}

func validSessionHandle(raw string) bool {
	if len(raw) != 43 {
		return false
	}
	value, err := base64.RawURLEncoding.Strict().DecodeString(raw)
	return err == nil && len(value) == 32
}

func (b *boundIdentity) configureSessions(ctx context.Context, metadata identity.OIDCMetadata, clients []signin.ClientRegistration, provider *signin.ZitadelProvider) error {
	cfg := b.cfg
	deployed := SessionDeployment{ProductID: cfg.ProductID, Environment: cfg.Environment, Issuer: cfg.Issuer, Audience: cfg.Audience}
	endpoints := make(map[string]*identity.TokenEndpoint, len(clients))
	opts := sessionsv06.Options{AgentClients: b.agentClients, CheckSession: provider.CheckSession, Clients: map[string]SessionLimits{}, Cipher: b.storage.Cipher, Workspace: b.options.Workspace}
	for i, client := range clients {
		endpoint, err := identity.NewTokenEndpoint(metadata, client.ClientID, client.ClientSecret)
		if err != nil {
			return err
		}
		endpoints[client.ClientID] = endpoint
		limits := SessionLimits{AbsoluteMs: 28800000, IdleMs: 1800000}
		if v := b.options.Clients[i].Limits; v != nil {
			limits = *v
		}
		opts.Clients[client.ClientID] = limits
	}
	if manage := b.options.AuthorizeManagement; manage != nil {
		opts.AuthorizeManagement = func(ctx context.Context, d SessionDeployment, actor sessionsv06.Actor, req SessionManagementRequest) (bool, error) {
			id, err := contract.DecodeIdentity(actor.Principal)
			if err != nil {
				return false, err
			}
			return manage(ctx, d, Identity(id), req)
		}
	}
	auth := b.client.authentication
	opts.VerifyAccess = func(ctx context.Context, scope binding.Scope, access string) (sessionsv06.LiveAccess, error) {
		principal, err := auth.VerifyClient(ctx, access, scope.ClientID)
		if err != nil {
			return sessionsv06.LiveAccess{}, err
		}
		id := principal.Identity()
		return sessionsv06.LiveAccess{Issuer: id.Issuer, Subject: id.Subject, ClientID: scope.ClientID, Audience: []string{scope.Audience}, Active: true, ExpiresAt: principal.ExpiresAt(), Principal: principal}, nil
	}
	opts.ExchangeRefresh = func(ctx context.Context, scope binding.Scope, refresh string, capture sessionsv06.CaptureRefresh) (sessionsv06.RefreshedTokens, error) {
		endpoint := endpoints[scope.ClientID]
		if endpoint == nil {
			return sessionsv06.RefreshedTokens{}, ErrUnauthenticated
		}
		access, replacement, err := endpoint.Refresh(ctx, refresh)
		if err != nil {
			return sessionsv06.RefreshedTokens{}, err
		}
		tokens := sessionsv06.ProviderTokens{AccessToken: access, RefreshToken: replacement}
		if err := capture(ctx, tokens); err != nil {
			return sessionsv06.RefreshedTokens{}, err
		}
		live, err := opts.VerifyAccess(ctx, scope, access)
		if err != nil {
			return sessionsv06.RefreshedTokens{}, err
		}
		digest := sha256.Sum256([]byte(refresh))
		return sessionsv06.RefreshedTokens{Evidence: binding.Evidence{
			Kind: binding.HumanEvidence, Source: binding.RefreshExchange, Issuer: live.Issuer, Subject: live.Subject, ClientID: live.ClientID, Audience: live.Audience, Active: true, ExpiresAt: live.ExpiresAt, ProofID: hex.EncodeToString(digest[:]),
		}, Tokens: tokens}, nil
	}
	opts.RevokeRefresh = func(ctx context.Context, scope binding.Scope, refresh string) error {
		endpoint := endpoints[scope.ClientID]
		if endpoint == nil {
			return ErrUnauthenticated
		}
		return endpoint.RevokeRefresh(ctx, refresh)
	}
	runtime, err := sessionsv06.New(b.storage.DB, deployed, opts)
	if err != nil {
		return err
	}
	if err := runtime.CheckRefreshCleanup(ctx); err != nil {
		return err
	}
	b.sessions = runtime
	return auth.EnableBoundSessions(func(ctx context.Context, handle, clientID string, activity bool) (auditflow.BoundIdentity, error) {
		if !validSessionHandle(handle) || endpoints[clientID] == nil {
			return auditflow.BoundIdentity{}, ErrUnauthenticated
		}
		used, err := runtime.Use(ctx, clientID, sessionsv06.Use{Handle: handle})
		if err != nil {
			return auditflow.BoundIdentity{}, err
		}
		principal := used.Live.Principal
		if principal == nil || principal.Kind() != "human" || used.Family.Kind != binding.HumanFamily {
			return auditflow.BoundIdentity{}, ErrUnauthenticated
		}
		id := principal.Identity()
		key, err := contract.EncodeIdentity(id.Issuer, id.Subject)
		if err != nil || key != used.Family.Principal {
			return auditflow.BoundIdentity{}, ErrUnauthenticated
		}
		return auditflow.BoundIdentity{
			Principal: principal, Enterprise: used.EnterpriseEvidence, AuthenticatedAt: used.AuthenticatedAt,
			Check: func(ctx context.Context, workspaceID string, authorized bool) error {
				input := sessionsv06.Use{Handle: handle, WorkspaceID: workspaceID}
				if authorized {
					input.Activity = activity
					_, err := runtime.Check(ctx, clientID, input)
					return err
				}
				current, err := runtime.Use(ctx, clientID, input)
				if err != nil {
					return err
				}
				if current.Family.FamilyID != used.Family.FamilyID || current.Family.Principal != key || current.Live.Principal == nil || !slices.Equal(current.Live.Principal.GrantedScopes(), principal.GrantedScopes()) {
					return ErrUnauthenticated
				}
				if workspaceID != "" {
					return b.checkWorkspace(ctx, workspaceID, clientID, id.Subject, used.EnterpriseEvidence)
				}
				return nil
			},
		}, nil
	})
}
