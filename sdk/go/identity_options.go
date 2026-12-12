package heimdall

import (
	"context"
	"slices"
	"time"

	"github.com/techsavvyash/heimdall/sdk/go/internal/auditflow"
	"github.com/techsavvyash/heimdall/sdk/go/internal/binding"
	"github.com/techsavvyash/heimdall/sdk/go/internal/configuration"
	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
	"github.com/techsavvyash/heimdall/sdk/go/internal/identity"
	"github.com/techsavvyash/heimdall/sdk/go/internal/postgres"
	"github.com/techsavvyash/heimdall/sdk/go/internal/sessionsv06"
	"github.com/techsavvyash/heimdall/sdk/go/internal/signin"
)

type SignInScope = signin.PolicyScope
type SignInPolicy = signin.Policy
type SignInMethod = signin.Method
type SignInStep = signin.Step
type SignInIntent = signin.Intent
type SignInSSO = signin.SSOPolicy
type SignInRegistration = signin.PasswordRegistration
type SignInRecovery = signin.PasswordRecovery
type EnrollmentPolicy = signin.Enrollment
type EnrollmentDomain = signin.Domain
type EnrollmentIdentity = signin.VerifiedIdentity
type EnrollmentAdmission = signin.Admission
type VerifiedInvitation = signin.Invitation
type DirectoryObservation = signin.DirectoryObservation

type SessionDeployment = sessionsv06.Deployment
type SessionScope = binding.Scope
type SessionLimits = sessionsv06.ClientLimits
type SessionLimitRange = sessionsv06.LimitRange
type WorkspaceSessionPolicy = sessionsv06.WorkspacePolicy
type WorkspaceSessionRule = sessionsv06.WorkspaceRule
type SessionManagementRequest = sessionsv06.ManagementRequest

type SignInClient struct {
	ClientID, Profile, RedirectURI, ClientSecret string
	Limits                                       *SessionLimits
}
type EnrollmentClaim struct {
	Scope     SignInScope
	Recipient Identity
	Admission EnrollmentAdmission
}

// IdentityOptions enables backend-bound sessions. Each client is an actual
// registered application. Credentials and identity policy come from the server.
type IdentityOptions struct {
	Clients                                   []SignInClient
	LoginCredential                           func(context.Context) (string, error)
	ZitadelAPIAudience, FederationCallbackURI string
	FlowLifetimeMS                            int64
	Registration                              *SignInRegistration
	Recovery                                  *SignInRecovery
	Workspace                                 *WorkspaceSessionPolicy
	Policy                                    func(context.Context, SignInScope) (SignInPolicy, error)
	VerifyInvitation                          func(context.Context, SignInScope, string, EnrollmentIdentity) (*VerifiedInvitation, error)
	ReadDirectory                             func(context.Context, SignInScope, string, string) (DirectoryObservation, error)
	// ClaimEnrollment consumes the product's verified source and supplies its sponsor.
	ClaimEnrollment     func(context.Context, EnrollmentClaim) (*Identity, error)
	AuthorizeManagement func(context.Context, SessionDeployment, Identity, SessionManagementRequest) (bool, error)
}

func snapshotOption[T any](input *T) *T {
	if input == nil {
		return nil
	}
	value := *input
	return &value
}
func captureIdentity(options *IdentityOptions) (*IdentityOptions, error) {
	if options == nil || len(options.Clients) == 0 || len(options.Clients) > 128 || options.LoginCredential == nil || options.Policy == nil {
		return nil, ErrInvalidArgument
	}
	o := *options
	o.Clients = slices.Clone(options.Clients)
	for i, c := range o.Clients {
		if c.Limits == nil && c.Profile != "browser" {
			return nil, ErrInvalidArgument
		}
		o.Clients[i].Limits = snapshotOption(c.Limits)
	}
	o.Registration = snapshotOption(o.Registration)
	o.Recovery = snapshotOption(o.Recovery)
	if w := snapshotOption(o.Workspace); w != nil {
		if w.Resolve == nil {
			return nil, ErrInvalidArgument
		}
		w.AuthenticationAge = snapshotOption(w.AuthenticationAge)
		w.Idle = snapshotOption(w.Idle)
		o.Workspace = w
	}
	return &o, nil
}

type boundIdentity struct {
	agentClients []string
	provider     *signin.ZitadelProvider
	client       *Client
	cfg          configuration.Config
	options      IdentityOptions
	storage      postgres.BoundSessionStore
	manifest     contract.Manifest
	sessions     *sessionsv06.Runtime
	flow         *signin.Flow[IssuedSession]
	tenantSSO    TenantSSOPolicySource
}

func newBoundIdentity(ctx context.Context, c *Client, opts Options, cfg configuration.Config, profile string, metadata identity.OIDCMetadata, manifest contract.Manifest) (*boundIdentity, error) {
	b := &boundIdentity{client: c, cfg: cfg, options: *opts.Identity, storage: *opts.Storage.BoundSessions, manifest: manifest, tenantSSO: opts.TenantSSOPolicy}
	if opts.Authority != nil {
		b.agentClients = opts.Authority.agentClients
	}
	o := b.options
	secret, err := auditflow.LoadCredential(ctx, opts.Credentials.ClientSecret)
	if err != nil {
		return nil, err
	}
	login, err := auditflow.LoadCredential(ctx, o.LoginCredential)
	if err != nil {
		return nil, err
	}
	clients := make([]signin.ClientRegistration, 0, len(o.Clients))
	for _, v := range o.Clients {
		if v.Profile == "browser" && v.ClientID == cfg.ClientID && v.ClientSecret == "" {
			v.ClientSecret = secret
		}
		clients = append(clients, signin.ClientRegistration{ClientID: v.ClientID, Profile: v.Profile, RedirectURI: v.RedirectURI, ClientSecret: v.ClientSecret})
	}
	provider, err := signin.NewZitadelProvider(ctx, signin.ZitadelConfig{
		Issuer: cfg.Issuer, Audience: cfg.Audience, TransportProfile: profile, LoginCredential: login, ZitadelAPIAudience: o.ZitadelAPIAudience,
		FederationCallbackURI: o.FederationCallbackURI, Clients: clients, Registration: o.Registration, Recovery: o.Recovery,
		Introspection: signin.IntrospectionCredentials{ClientID: cfg.ClientID, ClientSecret: secret},
	})
	if err != nil {
		return nil, err
	}
	b.provider = provider
	if err = b.configureSessions(ctx, metadata, clients, provider); err != nil {
		return nil, err
	}
	store, err := signin.NewPostgresStore(b.storage.DB)
	if err != nil {
		return nil, err
	}
	key, err := b.storage.Cipher.SignInKey(cfg.ProductID, cfg.Environment)
	if err != nil {
		return nil, err
	}
	deps := signin.Dependencies[IssuedSession]{
		Store: store, Provider: provider, Policy: b.policy,
		BeginBinding: func(ctx context.Context, scope binding.Scope) (binding.Flow, error) {
			return b.sessions.Begin(ctx, scope.ClientID, nil)
		},
		Complete: b.complete, AuditEnrollment: b.auditEligibility,
	}
	if o.VerifyInvitation != nil {
		deps.VerifyInvitation = func(ctx context.Context, s SignInScope, ref string, user EnrollmentIdentity) (*VerifiedInvitation, error) {
			return callIdentityPort(ctx, func(ctx context.Context) (*VerifiedInvitation, error) { return o.VerifyInvitation(ctx, s, ref, user) })
		}
	}
	if o.ReadDirectory != nil {
		deps.ReadDirectory = b.readDirectory
	}
	b.flow, err = signin.New(signin.Config{ProductID: cfg.ProductID, Environment: cfg.Environment, Issuer: cfg.Issuer, Audience: cfg.Audience, TransportProfile: profile,
		Clients: clients, FlowKey: [32]byte(key), FlowLifetimeMS: o.FlowLifetimeMS}, deps)
	if err != nil {
		return nil, err
	}
	return b, nil
}

// Bound application ports even when an adapter ignores cancellation.
func callIdentityPort[T any](ctx context.Context, run func(context.Context) (T, error)) (T, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	return auditflow.CallPort(ctx, run)
}
