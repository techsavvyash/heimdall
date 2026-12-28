// The lab drives the same public Go package that a product imports.
package main

import (
	"bufio"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"strings"
	"sync/atomic"
	"time"

	_ "github.com/lib/pq"
	h "github.com/techsavvyash/heimdall/sdk/go"
	"github.com/techsavvyash/heimdall/sdk/go/postgres"
	"github.com/techsavvyash/heimdall/sdk/go/provisioning"
)

type oauthFixture struct {
	Issuer, Resource, Format, Secret string
	Clients                          []h.OAuthResourceClient
	Policies                         []h.ClientPolicy
}

type options struct {
	OAuth                                                                                                 *oauthFixture
	Lifecycle                                                                                             *lifecycleConfig
	FixedWorkspace                                                                                        string
	PolicyStack                                                                                           *policyConfig
	Authority                                                                                             *authorityConfig
	Config, Manifest                                                                                      json.RawMessage
	Clients                                                                                               []h.SignInClient
	ClientSecret, OpenFGAKey, LoginToken, AdminToken, ZitadelAPIAudience, Operator, FederationCallbackURI string
	Key, CursorKey                                                                                        []byte
	DirectoryAgent, DirectoryDisplayPermission                                                            string
	IdentityFreshnessMS                                                                                   int64
	FlowLifetimeMS                                                                                        int64
	Registration                                                                                          *h.SignInRegistration
	Recovery                                                                                              *h.SignInRecovery
}

type controls struct {
	OAuthGrant h.OAuthGrant
	OAuthLink  *h.OAuthSessionLink
	LinkDown   bool
	Lifecycle  lifecycleHost
	authorityHost
	policyHost
	PolicyDown, DirectoryDown, EnrichmentDown bool
	Policy, ChangeOnClaim                     *h.SignInPolicy
	Policies                                  map[string]*h.SignInPolicy
	Rules                                     map[string]*h.WorkspaceSessionRule
	ClientRules                               map[string]map[string]*h.WorkspaceSessionRule
	InvitationRef, Sponsor, ExpectedRecipient string
	Invitation                                *h.VerifiedInvitation
	Directory                                 h.DirectoryObservation
	RefreshGate, WriteGate                    string
	refreshIssuer                             string
}
type request struct {
	Execution                                                h.ExecutionCredential
	Op, Actor, Name, Target, Key, Workspace, Permission, Raw string
	OrganizationID, Token, Revision                          string
	Roles, Workspaces                                        []string
	Enrollments                                              []postgres.DirectoryReactivationEnrollment
	Legacy, Activity                                         bool
	Options                                                  options
	Input                                                    json.RawMessage
	Credential                                               h.SessionCredential
	Page                                                     h.MemberQuery
}
type worker struct {
	lifecycle                    *lifecycleWorker
	fixedWorkspace               string
	app                          *h.Client
	db                           *sql.DB
	actors                       map[string]*h.Principal
	product, environment, issuer string
	claims                       atomic.Int64
}

type record = map[string]any

type controllerKey struct{}

func settings(ctx context.Context) *controls { return ctx.Value(controllerKey{}).(*controls) }
func scope(ctx context.Context, policy h.SignInScope) (h.SignInPolicy, error) {
	input := settings(ctx)
	if input.PolicyDown {
		return h.SignInPolicy{}, h.ErrUnavailable
	}
	if p := input.Policies[policy.WorkspaceID]; p != nil {
		return *p, nil
	}
	if p := input.Policy; p != nil {
		return *p, nil
	}
	return h.SignInPolicy{Revision: "v1", Methods: []h.SignInMethod{"password"}, Enrollment: h.EnrollmentPolicy{Kind: "public"}}, nil
}

func (w *worker) init(ctx context.Context, q request) (any, error) {
	s := q.Options
	var cfg struct{ ProductID, Environment, Issuer string }
	if err := json.Unmarshal(s.Config, &cfg); err != nil {
		return nil, err
	}
	st := postgres.StorageOptions{ProductID: cfg.ProductID, Environment: cfg.Environment, AuditSinks: []string{"siem"}}
	if !q.Legacy {
		st.BoundSessions = &postgres.BoundSessionKeys{ActiveKeyID: "test", Keys: map[string][]byte{"test": s.Key}}
	}
	storage, err := postgres.NewManagedStorage(w.db, st)
	if err != nil {
		return nil, err
	}
	if q.Op == "ready" {
		return record{"ready": true}, storage.Ready(ctx)
	}
	displayPermission := s.DirectoryDisplayPermission
	if displayPermission == "" {
		displayPermission = "members.manage"
	}
	opt := h.Options{
		Storage: storage, PolicyVersion: "identity-v1", IdentityFreshnessMs: &s.IdentityFreshnessMS,
		Credentials: h.Credentials{
			ClientSecret: func(context.Context) (string, error) { return s.ClientSecret, nil },
			OpenFGAKey:   func(context.Context) (string, error) { return s.OpenFGAKey, nil },
		},
		AuthorizeWorkspaceCreation: func(_ context.Context, actor *h.Principal, _ string) (bool, error) {
			return actor.Identity().Subject == s.Operator, nil
		},
		MembershipDirectory: &h.MembershipDirectoryOptions{Permission: "members.manage", ActiveKeyID: "member", Keys: map[string][]byte{"member": s.CursorKey},
			ResolveKind: func(_ context.Context, id h.Identity) (string, error) {
				if id.Issuer != w.issuer {
					return "", h.ErrUnavailable
				}
				if id.Subject == s.DirectoryAgent {
					return "agent", nil
				}
				return "human", nil
			},
			Zitadel: &h.ZitadelMemberDirectoryOptions{DisplayNamePermission: displayPermission, Token: func(ctx context.Context, _ h.MembershipDirectoryScope) (string, error) {
				if settings(ctx).EnrichmentDown {
					return "", h.ErrUnavailable
				}
				return s.AdminToken, nil
			}}},
	}
	if cfg.ProductID == "support" {
		opt.MembershipDirectory = nil
	}
	w.fixedWorkspace = s.FixedWorkspace
	if !q.Legacy {
		opt.Identity = &h.IdentityOptions{
			Clients: s.Clients, ZitadelAPIAudience: s.ZitadelAPIAudience, FederationCallbackURI: s.FederationCallbackURI,
			Registration: s.Registration, Recovery: s.Recovery, FlowLifetimeMS: s.FlowLifetimeMS,
			LoginCredential: func(context.Context) (string, error) { return s.LoginToken, nil },
			Policy:          scope,
			Workspace: &h.WorkspaceSessionPolicy{
				AuthenticationAge: &h.SessionLimitRange{MinMs: 100, MaxMs: 28800000}, Idle: &h.SessionLimitRange{MinMs: 100, MaxMs: 28800000},
				Resolve: func(ctx context.Context, scope h.SessionScope, workspace string) (*h.WorkspaceSessionRule, error) {
					s := settings(ctx)
					if s.PolicyDown {
						return nil, h.ErrUnavailable
					}
					if rule := s.ClientRules[scope.ClientID][workspace]; rule != nil {
						return rule, nil
					}
					return s.Rules[workspace], nil
				}},
			VerifyInvitation: func(ctx context.Context, _ h.SignInScope, ref string, _ h.EnrollmentIdentity) (*h.VerifiedInvitation, error) {
				s := settings(ctx)
				if s.InvitationRef == ref {
					return s.Invitation, nil
				}
				return nil, nil
			},
			ReadDirectory: func(ctx context.Context, _ h.SignInScope, _, _ string) (h.DirectoryObservation, error) {
				s := settings(ctx)
				if s.DirectoryDown {
					return h.DirectoryObservation{}, h.ErrUnavailable
				}
				return s.Directory, nil
			},
			ClaimEnrollment: func(ctx context.Context, claim h.EnrollmentClaim) (*h.Identity, error) {
				c := settings(ctx)
				if c.Sponsor == "" || c.ExpectedRecipient != claim.Recipient.Subject || claim.Admission.IdempotencyKey == "" {
					return nil, nil
				}
				w.claims.Add(1)
				if c.ChangeOnClaim != nil {
					c.Policy = c.ChangeOnClaim
				}
				return &h.Identity{Issuer: cfg.Issuer, Subject: c.Sponsor}, nil
			},
			AuthorizeManagement: func(_ context.Context, _ h.SessionDeployment, actor h.Identity, _ h.SessionManagementRequest) (bool, error) {
				return actor.Subject == s.Operator, nil
			},
		}
	}
	if o := s.OAuth; o != nil {
		opt.ClientPolicies = o.Policies
		opt.OAuth = &h.OAuthResourceOptions{
			Resource: o.Resource, Format: o.Format, Clients: o.Clients,
			AuthorizationServer: &h.OAuthAuthorizationServer{
				Issuer: o.Issuer, JWKSURI: o.Issuer + "/jwks", IntrospectionEndpoint: o.Issuer + "/introspect",
				ClientID: "api", ClientSecret: func(context.Context) (string, error) { return o.Secret, nil },
			},
			ResolveSession: func(ctx context.Context, grant h.OAuthGrant) (*h.OAuthSessionLink, error) {
				s := settings(ctx)
				if s.LinkDown {
					return nil, h.ErrUnavailable
				}
				if grant != s.OAuthGrant {
					return nil, nil
				}
				return s.OAuthLink, nil
			},
		}
	}
	if s.Authority != nil {
		configureAuthority(&opt, s)
	}
	if s.PolicyStack != nil {
		if err := configurePolicies(&opt, s); err != nil {
			return nil, err
		}
	}
	w.lifecycle = configureLifecycle(&opt, s, cfg.ProductID, cfg.Environment, cfg.Issuer)
	w.product, w.environment, w.issuer = cfg.ProductID, cfg.Environment, cfg.Issuer
	w.app, err = h.New(ctx, s.Config, s.Manifest, opt)
	return record{"ready": true}, err
}

func (w *worker) command(ctx context.Context, q request) (any, error) {
	actor := w.actors[q.Actor]
	if strings.HasPrefix(q.Op, "lifecycle.") {
		return w.lifecycleCommand(ctx, q, actor)
	}
	if strings.HasPrefix(q.Op, "product.") {
		return w.productRequest(ctx, q, actor)
	}
	if strings.HasPrefix(q.Op, "policy.") {
		return w.policyCommand(ctx, q, actor)
	}
	if strings.HasPrefix(q.Op, "agent.") || strings.HasPrefix(q.Op, "task.") {
		return w.authorityCommand(ctx, q, actor)
	}
	if strings.HasPrefix(q.Op, "directory") {
		return w.directory(ctx, q, actor)
	}
	switch q.Op {
	case "deliver":
		var s struct{ ProductID, Environment, SinkID, TenantID, Token, Endpoint, TransportProfile string }
		if err := json.Unmarshal(q.Input, &s); err != nil {
			return nil, err
		}
		delivery, err := postgres.NewAuditDelivery(w.db, postgres.AuditDeliveryOptions{
			ProductID: s.ProductID, Environment: s.Environment, SinkID: s.SinkID,
			TenantID: s.TenantID, Token: s.Token, Endpoint: s.Endpoint, TransportProfile: s.TransportProfile,
		})
		if err != nil {
			return nil, err
		}
		result, err := delivery.Deliver(ctx, 100)
		return record{"attempted": result.Attempted, "delivered": result.Delivered, "quarantined": result.Quarantined}, err
	case "claimCount":
		return record{"claims": w.claims.Load()}, nil
	case "ready", "init":
		return w.init(ctx, q)
	case "begin":
		var input h.SignInBegin
		if err := json.Unmarshal(q.Input, &input); err != nil {
			return nil, err
		}
		return w.app.SignIn().Begin(ctx, input)
	case "advance":
		var input h.SignInAdvance
		if err := json.Unmarshal(q.Input, &input); err != nil {
			return nil, err
		}
		result, err := w.app.SignIn().Advance(ctx, input)
		if err != nil {
			return nil, err
		}
		if result.Progress != nil {
			return result.Progress, nil
		}
		if result.Kind == "completed" {
			return record{"kind": result.Kind, "session": result.Session}, nil
		}
		return record{"kind": result.Kind}, nil
	case "verify":
		p, err := w.app.Tokens().Verify(ctx, q.Raw)
		if err != nil {
			return nil, err
		}
		return record{"subject": p.Identity().Subject}, nil
	case "pkce":
		pair, err := h.NewPKCE()
		if err != nil {
			return nil, err
		}
		return record{"verifier": pair.Verifier, "codeChallenge": pair.CodeChallenge, "codeChallengeMethod": pair.CodeChallengeMethod}, nil
	case "oauth":
		var credential h.OAuthCredential
		if err := json.Unmarshal(q.Input, &credential); err != nil {
			return nil, err
		}
		p, err := w.app.OAuth().Authenticate(ctx, credential)
		if err != nil {
			return nil, err
		}
		w.actors[q.Actor] = p
		proof, ok := p.OAuth()
		if !ok {
			return nil, h.ErrUnavailable
		}
		return record{"clientId": proof.ClientID, "subject": p.Identity().Subject, "workspaceId": proof.WorkspaceID, "scopes": append([]string{}, proof.GrantedScopes...)}, nil
	case "authenticate":
		p, err := w.app.Authenticate(ctx, q.Credential, h.AuthenticateOptions{Activity: q.Activity})
		if err != nil {
			return nil, err
		}
		w.actors[q.Actor] = p
		return record{"issuer": p.Identity().Issuer, "subject": p.Identity().Subject, "kind": p.Kind(), "clientId": p.ClientID()}, nil
	case "refresh":
		if c := settings(ctx); c.RefreshGate != "" {
			c.refreshIssuer = w.issuer
		}
		return w.app.Sessions().Refresh(ctx, q.Credential)
	case "list":
		return w.app.Sessions().List(ctx, actor, q.Target, h.SessionPageQuery{Limit: q.Page.Limit, Cursor: q.Page.Cursor})
	case "revoke":
		return w.app.Sessions().Revoke(ctx, actor, q.Target, q.Key)
	case "revokeAll":
		return w.app.Sessions().RevokeAll(ctx, actor, q.Target, q.Key)
	case "revokeByClient":
		return w.app.Sessions().RevokeByClient(ctx, actor, q.Target, q.Key)
	case "retryProviderCleanup":
		status, err := w.app.Sessions().RetryProviderCleanup(ctx, actor, q.Target)
		return record{"providerCleanup": status}, err
	case "create":
		return w.app.Onboarding().Create(ctx, actor, h.WorkspaceCreateInput{Name: q.Name, IdempotencyKey: q.Key})
	}
	tenant := w.app.Tenant(q.Workspace)
	member := h.MembershipInput{Target: h.Identity{Issuer: w.issuer, Subject: q.Target}, IdempotencyKey: q.Key}
	switch q.Op {
	case "require":
		return record{}, tenant.Require(ctx, actor, q.Permission)
	case "timing":
		return record{"validatedAt": actor.ValidatedAt(), "expiresAt": actor.ExpiresAt()}, nil
	case "can":
		allowed, err := tenant.Can(ctx, actor, q.Permission)
		return record{"allowed": allowed}, err
	case "roles":
		roles, err := tenant.Roles(ctx, actor)
		return record{"roles": roles}, err
	case "members":
		return tenant.Memberships().List(ctx, actor, q.Page)
	case "add":
		return tenant.Memberships().Add(ctx, actor, h.MembershipRolesInput{MembershipInput: member, Roles: q.Roles})
	case "assignRoles":
		return tenant.Memberships().AssignRoles(ctx, actor, h.MembershipRolesInput{MembershipInput: member, Roles: q.Roles})
	case "remove":
		return tenant.Memberships().Remove(ctx, actor, member)
	case "transferOwnership":
		return tenant.Memberships().TransferOwnership(ctx, actor, member)
	}
	return nil, h.ErrInvalidArgument
}

func (w *worker) directory(ctx context.Context, q request, actor *h.Principal) (any, error) {
	options := provisioning.DirectoryReaderOptions{Issuer: w.issuer, OrganizationID: q.OrganizationID, Token: q.Token, TransportProfile: "loopback"}
	switch q.Op {
	case "directoryObserve":
		observe, err := postgres.NewDirectoryDeactivation(w.db, w.product, w.environment, options)
		if err != nil {
			return nil, err
		}
		result, err := observe(ctx, q.Target)
		return record{"state": result.State}, err
	case "directoryPending", "directoryCleanup":
		cleanup, err := postgres.NewDirectoryCleanup(w.db, w.product, w.environment, w.issuer, q.OrganizationID, "loopback")
		if err != nil {
			return nil, err
		}
		if q.Op == "directoryPending" {
			items, err := cleanup.Pending(ctx, "", 25)
			out := make([]record, 0, len(items))
			for _, item := range items {
				out = append(out, record{"subject": item.Subject, "revision": item.Revision})
			}
			return out, err
		}
		result, err := cleanup.Reconcile(ctx, w.app, actor, q.Target, q.Revision, q.Workspaces)
		if err != nil || result != nil {
			return result, err
		}
		return record{"status": "confirmed"}, nil
	case "directoryPrepare":
		prepare, err := postgres.NewDirectoryReactivation(w.db, w.product, w.environment, options)
		if err != nil {
			return nil, err
		}
		return prepare(ctx, q.Target, q.Revision)
	case "directoryRelease":
		release, err := postgres.NewDirectoryReactivationRelease(w.db, w.product, w.environment, options)
		if err != nil {
			return nil, err
		}
		return record{}, release(ctx, q.Target, q.Revision, q.Enrollments)
	}
	return nil, h.ErrInvalidArgument
}

func main() {
	http.DefaultTransport = refreshGateTransport{base: http.DefaultTransport}
	db, err := sql.Open("postgres", os.Getenv("HEIMDALL_BINDING_DATABASE_URL"))
	if err != nil {
		os.Exit(2)
	}
	defer db.Close()
	db.SetMaxOpenConns(5)
	w := &worker{actors: map[string]*h.Principal{}, db: db}
	input := bufio.NewScanner(os.Stdin)
	input.Buffer(make([]byte, 8192), 1<<20)
	output := json.NewEncoder(os.Stdout)
	for input.Scan() {
		var message struct {
			Request request
			Scope   controls
		}
		if json.Unmarshal(input.Bytes(), &message) != nil {
			os.Exit(2)
		}
		ctx, cancel := context.WithTimeout(context.WithValue(context.Background(), controllerKey{}, &message.Scope), 18*time.Second)
		result, err := w.command(ctx, message.Request)
		cancel()
		response := record{"ok": result}
		if err != nil {
			code := "unexpected"
			var domain *h.Error
			if errors.As(err, &domain) {
				code = domain.Error()
			}
			response = record{"error": code}
			if domain != nil && domain.OperationID != "" {
				response["operationId"] = domain.OperationID
			}
		}
		if output.Encode(response) != nil {
			os.Exit(2)
		}
	}
	if input.Err() != nil {
		os.Exit(2)
	}
}
