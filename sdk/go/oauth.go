package heimdall

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"maps"
	"regexp"
	"slices"

	"github.com/techsavvyash/heimdall/sdk/go/internal/auditflow"
	"github.com/techsavvyash/heimdall/sdk/go/internal/configuration"
	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
	"github.com/techsavvyash/heimdall/sdk/go/internal/execution"
	"github.com/techsavvyash/heimdall/sdk/go/internal/identity"
)

// OAuthAuthorizationServer pins an access-token authority. Its client credentials
// are used only to introspect tokens. The sign-in issuer is configured separately.
type OAuthAuthorizationServer struct {
	Issuer, JWKSURI, IntrospectionEndpoint, ClientID string
	ClientSecret                                     func(context.Context) (string, error)
}

// OAuthResourceClient maps one verified calling client to a registered sign-in
// client. Permissions maps each allowed tenant permission to one required scope.
type OAuthResourceClient struct {
	ClientID, SessionClientID string
	Permissions               map[string]string
}

// OAuthGrant is the trusted lookup key sent to ResolveSession. TokenDigest is
// lowercase hex SHA-256 of this exact access token. TokenID may be absent for
// opaque tokens. No bearer or session secret is provided to the lookup.
type OAuthGrant struct {
	ProductID, Environment, Issuer, Resource string
	ClientID, Subject, TokenID, TokenDigest  string
	SessionIssuer, SessionClientID           string
}

// OAuthSessionLink is stored by the product at consent. Subject is the local
// verified human subject. Link each grant to exactly one session and workspace.
type OAuthSessionLink struct {
	SessionCredential
	Subject, WorkspaceID string
}

// OAuthResourceOptions requires a bound deployment with client policies. The
// issuer defaults to the sign-in issuer. Format defaults to "jwt" (RFC 9068).
// "opaque" requires an access-token-only introspection endpoint.
type OAuthResourceOptions struct {
	Resource, Format    string
	AuthorizationServer *OAuthAuthorizationServer
	Clients             []OAuthResourceClient
	// Return nil for absent/revoked consent. Never infer a link from a subject,
	// email, request parameter or ambient cookie.
	ResolveSession func(context.Context, OAuthGrant) (*OAuthSessionLink, error)
}

// OAuthCredential.Resource comes from trusted route configuration.
type OAuthCredential struct {
	Resource, AccessToken string
}

type OAuthContext = identity.OAuthContext

// OAuthResource authenticates a grant for tenant decisions only.
type OAuthResource struct {
	auth   *auditflow.Authentication
	tokens *identity.OAuthTokenVerifier
	base   OAuthGrant
	*oauthOptions
}

type oauthOptions struct {
	resource, format string
	server           *OAuthAuthorizationServer
	clients          map[string]OAuthResourceClient
	resolve          func(context.Context, OAuthGrant) (*OAuthSessionLink, error)
}

var oauthClientID = regexp.MustCompile(`^[!-~]{1,512}$`)

func captureOAuth(input *OAuthResourceOptions, clients *execution.Registry, manifest contract.Manifest) (*oauthOptions, error) {
	if input == nil {
		return nil, nil
	}
	if clients == nil || input.ResolveSession == nil || len(input.Clients) == 0 || len(input.Clients) > 128 {
		return nil, ErrInvalidArgument
	}
	out := &oauthOptions{resource: input.Resource, format: input.Format, clients: make(map[string]OAuthResourceClient), resolve: input.ResolveSession}
	if out.format == "" {
		out.format = "jwt"
	}
	if input.AuthorizationServer != nil {
		copy := *input.AuthorizationServer
		out.server = &copy
	}
	for _, client := range input.Clients {
		if !oauthClientID.MatchString(client.ClientID) || !clients.Accepts(client.SessionClientID, "human", "independent") ||
			len(client.Permissions) == 0 || len(client.Permissions) > 1024 {
			return nil, ErrInvalidArgument
		}
		if _, exists := out.clients[client.ClientID]; exists {
			return nil, ErrInvalidArgument
		}
		for permission, scope := range client.Permissions {
			if !slices.Contains(manifest.Permissions, permission) || !contract.ApplicationScope(scope) {
				return nil, ErrInvalidArgument
			}
		}
		client.Permissions = maps.Clone(client.Permissions)
		out.clients[client.ClientID] = client
	}
	return out, nil
}

func (o *oauthOptions) bind(auth *auditflow.Authentication, cfg configuration.Config, metadata identity.OIDCMetadata, credentials Credentials, profile string) (*OAuthResource, error) {
	server := o.server
	if server == nil {
		server = &OAuthAuthorizationServer{Issuer: cfg.Issuer, JWKSURI: metadata.JWKSURI, IntrospectionEndpoint: metadata.IntrospectionEndpoint, ClientID: cfg.ClientID, ClientSecret: credentials.ClientSecret}
	}
	tokens, err := identity.NewOAuthTokenVerifier(identity.OAuthTokenConfig{
		Issuer: server.Issuer, Resource: o.resource, Format: o.format, Profile: profile, JWKSURI: server.JWKSURI,
		IntrospectionEndpoint: server.IntrospectionEndpoint, ClientID: server.ClientID, ClientSecret: server.ClientSecret,
	}, nil)
	if err != nil {
		return nil, err
	}
	return &OAuthResource{auth: auth, tokens: tokens, oauthOptions: o, base: OAuthGrant{
		ProductID: cfg.ProductID, Environment: cfg.Environment, SessionIssuer: cfg.Issuer, Issuer: server.Issuer, Resource: o.resource,
	}}, nil
}

// OAuth is nil unless the resource-server profile was explicitly configured.
func (c *Client) OAuth() *OAuthResource {
	if c == nil {
		return nil
	}
	return c.oauth
}

func (o *OAuthResource) link(ctx context.Context, grant OAuthGrant) (OAuthSessionLink, error) {
	link, err := o.resolve(ctx, grant)
	if cancel := contract.CheckCancellation(ctx); cancel != nil {
		return OAuthSessionLink{}, cancel
	}
	if err != nil {
		return OAuthSessionLink{}, ErrUnavailable
	}
	if link == nil {
		return OAuthSessionLink{}, ErrUnauthenticated
	}
	l := *link
	if l.ClientID != grant.SessionClientID || !validSessionHandle(l.Handle) || !tenantID.MatchString(l.WorkspaceID) ||
		l.Subject == "" || (grant.Issuer == grant.SessionIssuer && l.Subject != grant.Subject) {
		return OAuthSessionLink{}, ErrUnauthenticated
	}
	return l, nil
}

// Authenticate verifies an access token without exchanging or forwarding it.
// Pass the returned actor directly to Tenant.Can or Tenant.Require for this request.
func (o *OAuthResource) Authenticate(ctx context.Context, credential OAuthCredential) (*Principal, error) {
	if ctx == nil || o == nil || o.auth == nil {
		return nil, ErrInvalidArgument
	}
	return o.auth.AuthenticateOAuth(ctx, func(op context.Context) (auditflow.OAuthAuthorization, error) {
		var denied auditflow.OAuthAuthorization
		if credential.Resource != o.resource {
			return denied, ErrUnauthenticated
		}
		proof, err := o.tokens.Verify(op, credential.AccessToken)
		if err != nil {
			return denied, err
		}
		client, ok := o.clients[proof.ClientID]
		if !ok {
			return denied, ErrUnauthenticated
		}
		key := o.base
		digest := sha256.Sum256([]byte(credential.AccessToken))
		key.TokenDigest, key.TokenID = hex.EncodeToString(digest[:]), proof.TokenID
		key.Subject, key.ClientID, key.SessionClientID = proof.Subject, proof.ClientID, client.SessionClientID
		link, err := o.link(op, key)
		if err != nil {
			return denied, err
		}

		return auditflow.OAuthAuthorization{
			SessionClientID: link.ClientID, Handle: link.Handle, SessionSubject: link.Subject,
			Grant: identity.OAuthBinding{
				Context:     OAuthContext{Issuer: key.Issuer, Resource: key.Resource, ClientID: key.ClientID, WorkspaceID: link.WorkspaceID, GrantedScopes: proof.GrantedScopes},
				Permissions: client.Permissions, ExpiresAt: proof.ExpiresAt,
				Recheck: func(check context.Context) error {
					fresh, err := o.tokens.Verify(check, credential.AccessToken)
					if err != nil {
						return err
					}
					if fresh.Subject != key.Subject || fresh.ClientID != key.ClientID || fresh.TokenID != key.TokenID ||
						fresh.ExpiresAt != proof.ExpiresAt || !slices.Equal(fresh.GrantedScopes, proof.GrantedScopes) {
						return ErrUnauthenticated
					}
					current, err := o.link(check, key)
					if err != nil {
						return err
					}
					if current != link {
						return ErrUnauthenticated
					}
					return nil
				},
			},
		}, nil
	})
}
