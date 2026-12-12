// The lab drives the same public Go package that a product imports.
package main

import (
	"bufio"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"os"
	"time"

	_ "github.com/lib/pq"
	h "github.com/techsavvyash/heimdall/sdk/go"
	"github.com/techsavvyash/heimdall/sdk/go/postgres"
)

type options struct {
	Config, Manifest                                                                                      json.RawMessage
	Clients                                                                                               []h.SignInClient
	ClientSecret, OpenFGAKey, LoginToken, AdminToken, ZitadelAPIAudience, Operator, FederationCallbackURI string
	Key, CursorKey                                                                                        []byte
	FlowLifetimeMS                                                                                        int64
	Registration                                                                                          *h.SignInRegistration
	Recovery                                                                                              *h.SignInRecovery
}

type controls struct {
	PolicyDown, DirectoryDown, EnrichmentDown bool
	Policy, ChangeOnClaim                     *h.SignInPolicy
	Policies                                  map[string]*h.SignInPolicy
	Rules                                     map[string]*h.WorkspaceSessionRule
	InvitationRef, Sponsor, ExpectedRecipient string
	Invitation                                *h.VerifiedInvitation
	Directory                                 h.DirectoryObservation
}
type request struct {
	Op, Actor, Name, Target, Key, Workspace, Permission, Raw string
	Roles                                                    []string
	Legacy, Activity                                         bool
	Options                                                  options
	Input                                                    json.RawMessage
	Credential                                               h.SessionCredential
	Page                                                     h.MemberQuery
}
type worker struct {
	app    *h.Client
	db     *sql.DB
	actors map[string]*h.Principal
	issuer string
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
	opt := h.Options{
		Storage: storage, PolicyVersion: "identity-v1", IdentityFreshnessMs: new(int64),
		Credentials: h.Credentials{
			ClientSecret: func(context.Context) (string, error) { return s.ClientSecret, nil },
			OpenFGAKey:   func(context.Context) (string, error) { return s.OpenFGAKey, nil },
		},
		AuthorizeWorkspaceCreation: func(_ context.Context, actor *h.Principal, _ string) (bool, error) {
			return actor.Identity().Subject == s.Operator, nil
		},
		MembershipDirectory: &h.MembershipDirectoryOptions{Permission: "members.manage", HumanOnly: true, ActiveKeyID: "member", Keys: map[string][]byte{"member": s.CursorKey},
			Zitadel: &h.ZitadelMemberDirectoryOptions{DisplayNamePermission: "members.manage", Token: func(ctx context.Context, _ h.MembershipDirectoryScope) (string, error) {
				if settings(ctx).EnrichmentDown {
					return "", h.ErrUnavailable
				}
				return s.AdminToken, nil
			}}},
	}
	if !q.Legacy {
		opt.Identity = &h.IdentityOptions{
			Clients: s.Clients, ZitadelAPIAudience: s.ZitadelAPIAudience, FederationCallbackURI: s.FederationCallbackURI,
			Registration: s.Registration, Recovery: s.Recovery, FlowLifetimeMS: s.FlowLifetimeMS,
			LoginCredential: func(context.Context) (string, error) { return s.LoginToken, nil },
			Policy:          scope,
			Workspace: &h.WorkspaceSessionPolicy{
				AuthenticationAge: &h.SessionLimitRange{MinMs: 100, MaxMs: 28800000}, Idle: &h.SessionLimitRange{MinMs: 100, MaxMs: 28800000},
				Resolve: func(ctx context.Context, _ h.SessionScope, workspace string) (*h.WorkspaceSessionRule, error) {
					s := settings(ctx)
					if s.PolicyDown {
						return nil, h.ErrUnavailable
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
	w.issuer = cfg.Issuer
	w.app, err = h.New(ctx, s.Config, s.Manifest, opt)
	return record{"ready": true}, err
}

func (w *worker) command(ctx context.Context, q request) (any, error) {
	actor := w.actors[q.Actor]
	switch q.Op {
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
	case "authenticate":
		p, err := w.app.Authenticate(ctx, q.Credential, h.AuthenticateOptions{Activity: q.Activity})
		if err != nil {
			return nil, err
		}
		w.actors[q.Actor] = p
		return record{"issuer": p.Identity().Issuer, "subject": p.Identity().Subject, "kind": p.Kind(), "clientId": p.ClientID()}, nil
	case "refresh":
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
	}
	return nil, h.ErrInvalidArgument
}

func main() {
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
		}
		if output.Encode(response) != nil {
			os.Exit(2)
		}
	}
	if input.Err() != nil {
		os.Exit(2)
	}
}
