package signin

import (
	"context"
	"crypto/cipher"
	"crypto/subtle"
	"errors"
	"net/url"
	"slices"
	"time"

	"github.com/techsavvyash/heimdall/sdk/go/internal/binding"
	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
	"github.com/techsavvyash/heimdall/sdk/go/internal/identity"
)

type Flow[T any] struct {
	scope    binding.Scope
	clients  map[string]ClientRegistration
	sealer   cipher.AEAD
	lifetime int64
	now      func() int64
	deps     Dependencies[T]
}

type turn struct {
	key       FlowKey
	expiresAt int64
	state     flowState
	scope     PolicyScope
	client    ClientRegistration
	policy    Policy
}

func New[T any](cfg Config, deps Dependencies[T]) (*Flow[T], error) {
	if cfg.TransportProfile == "" {
		cfg.TransportProfile = "production"
	}
	if cfg.FlowLifetimeMS == 0 {
		cfg.FlowLifetimeMS = 300000
	}
	if !identifier(cfg.ProductID, 64) || !identifier(cfg.Environment, 64) ||
		!identifier(cfg.Audience, 128) || !timestamp(cfg.FlowLifetimeMS) || cfg.FlowLifetimeMS > 300000 ||
		cfg.FlowKey == [32]byte{} || len(cfg.Clients) == 0 || deps.Store == nil || deps.Provider == nil ||
		deps.Policy == nil || deps.BeginBinding == nil || deps.Complete == nil || deps.AuditEnrollment == nil ||
		contract.ValidateEndpoint(cfg.Issuer, cfg.TransportProfile) != nil {
		return nil, contract.ErrInvalidArgument
	}
	issuer, err := url.Parse(cfg.Issuer)
	if err != nil || issuer.Scheme+"://"+issuer.Host != cfg.Issuer ||
		(issuer.Scheme == "https" && issuer.Port() == "443") || (issuer.Scheme == "http" && issuer.Port() == "80") {
		return nil, contract.ErrInvalidArgument
	}
	sealer, err := newSealer(cfg.FlowKey)
	if err != nil {
		return nil, err
	}
	clients := make(map[string]ClientRegistration, len(cfg.Clients))
	for _, client := range cfg.Clients {
		if err := validateClient(client, cfg.TransportProfile == "loopback"); err != nil {
			return nil, err
		}
		if _, found := clients[client.ClientID]; found {
			return nil, contract.ErrInvalidArgument
		}
		clients[client.ClientID] = client
	}
	return &Flow[T]{
		scope:   binding.Scope{ProductID: cfg.ProductID, Environment: cfg.Environment, Issuer: cfg.Issuer, Audience: cfg.Audience},
		clients: clients, sealer: sealer, lifetime: cfg.FlowLifetimeMS, now: func() int64 { return time.Now().UnixMilli() }, deps: deps,
	}, nil
}

func safeError(err error) error {
	if err == nil {
		return nil
	}
	var domain *contract.Error
	if errors.As(err, &domain) {
		return contract.NewError(domain.Code, domain.OperationID)
	}
	return contract.ErrUnavailable
}

func (f *Flow[T]) policy(ctx context.Context, scope PolicyScope) (Policy, string, error) {
	if err := contract.CheckCancellation(ctx); err != nil {
		return Policy{}, "", err
	}
	p, err := f.deps.Policy(ctx, scope)
	if cancelled := contract.CheckCancellation(ctx); cancelled != nil {
		return Policy{}, "", cancelled
	}
	if err != nil {
		return Policy{}, "", err
	}
	return normalizePolicy(p, scope.WorkspaceID)
}

func (f *Flow[T]) Begin(ctx context.Context, in BeginInput) (result Progress, err error) {
	defer func() { err = safeError(err) }()
	if ctx == nil {
		return Progress{}, contract.ErrInvalidArgument
	}
	ctx, cancel := context.WithTimeout(ctx, 25*time.Second)
	defer cancel()
	if err := contract.CheckCancellation(ctx); err != nil {
		return Progress{}, err
	}
	client, ok := f.clients[in.ClientID]
	browser := secretBytes(in.BrowserBinding)
	if !ok || browser == nil || (in.Intent != SignIn && in.Intent != Enroll && in.Intent != Recover) ||
		(in.WorkspaceID != "" && !identifier(in.WorkspaceID, 128)) ||
		(in.InvitationRef != "" && (!visible(in.InvitationRef, 512) || in.Intent != Enroll)) {
		return Progress{}, contract.ErrInvalidArgument
	}
	scope := PolicyScope{Scope: f.scope, WorkspaceID: in.WorkspaceID, Intent: in.Intent}
	scope.ClientID = client.ClientID
	policy, stamp, err := f.policy(ctx, scope)
	if err != nil {
		return Progress{}, err
	}
	step, method, err := f.firstStep(in, policy)
	if err != nil {
		return Progress{}, err
	}
	if (policy.Enrollment.Kind == "invitation-only" && in.Intent == Enroll) != (in.InvitationRef != "") {
		return Progress{}, contract.ErrForbidden
	}
	browserClient := client.Profile == "browser"
	if in.Intent == Recover || browserClient {
		if in.CodeChallenge != "" {
			return Progress{}, contract.ErrInvalidArgument
		}
	} else if secretBytes(in.CodeChallenge) == nil {
		return Progress{}, contract.ErrInvalidArgument
	}

	expiresAt := f.now() + f.lifetime
	state := flowState{Version: 1, Intent: in.Intent, Method: method, WorkspaceID: scope.WorkspaceID,
		InvitationRef: in.InvitationRef, PolicyStamp: stamp, State: secret(), Challenge: in.CodeChallenge}
	if in.Intent == Recover {
		state.Flow = secret()
	} else {
		started, err := f.deps.BeginBinding(ctx, scope.Scope)
		if err != nil {
			return Progress{}, err
		}
		if secretBytes(started.Flow) == nil {
			return Progress{}, contract.ErrUnavailable
		}
		state.Flow = started.Flow
	}
	if err := contract.CheckCancellation(ctx); err != nil {
		return Progress{}, err
	}
	if browserClient {
		state.Verifier = secret()
		state.Challenge = pkce(state.Verifier)
	}
	var location string
	if step == FederationStep {
		authURL, err := f.authorization(client, state, policy)
		if err != nil {
			return Progress{}, err
		}
		prepared, err := f.deps.Provider.StartFederation(ctx, FederationStart{authURL, state.State, *policy.SSO})
		if err != nil {
			return Progress{}, err
		}
		state.AuthRequestID, state.IntentID, state.AuthorizationURL =
			prepared.AuthRequestID, prepared.IntentID, prepared.AuthorizationURL
		location = prepared.AuthorizationURL
	}
	if err := f.fresh(ctx, expiresAt); err != nil {
		return Progress{}, err
	}
	ref := secret()
	key := FlowKey{scope.Scope, digest(secretBytes(ref)), digest(browser)}
	record, err := seal(f.sealer, key, step, expiresAt, state)
	if err != nil {
		return Progress{}, err
	}
	if err := f.deps.Store.Start(ctx, key, record); err != nil {
		return Progress{}, err
	}
	if err := f.fresh(ctx, expiresAt); err != nil {
		return Progress{}, err
	}
	return progress(step, ref, expiresAt, location)
}

func (f *Flow[T]) firstStep(in BeginInput, policy Policy) (Step, Method, error) {
	method := in.Method
	if method == "" {
		method = Password
		if policy.SSO != nil {
			method = SSO
		}
	}
	if policy.SSO != nil {
		if method != SSO || !slices.Contains(policy.Methods, SSO) || in.Intent == Recover {
			return "", "", contract.ErrForbidden
		}
		if !f.deps.Provider.SupportsFederation() {
			return "", "", contract.ErrUnavailable
		}
		return FederationStep, method, nil
	}
	if !slices.Contains(policy.Methods, Password) {
		return "", "", contract.ErrForbidden
	}
	if method == Register && in.Intent == Enroll && policy.Enrollment.Kind == "public" && policy.AllowRegistration {
		if !f.deps.Provider.SupportsRegistration() {
			return "", "", contract.ErrUnavailable
		}
		return RegistrationStep, method, nil
	}
	if method == Password && in.Intent != Recover {
		return PasswordStep, method, nil
	}
	if method == Password && policy.AllowRecovery && policy.Enrollment.Kind == "public" {
		if !f.deps.Provider.SupportsRecovery() {
			return "", "", contract.ErrUnavailable
		}
		return RecoveryStep, method, nil
	}
	return "", "", contract.ErrForbidden
}

func (f *Flow[T]) Advance(ctx context.Context, in AdvanceInput) (value Result[T], err error) {
	defer func() { err = safeError(err) }()
	if ctx == nil {
		return value, contract.ErrInvalidArgument
	}
	ctx, cancel := context.WithTimeout(ctx, 25*time.Second)
	defer cancel()
	if err := contract.CheckCancellation(ctx); err != nil {
		return value, err
	}
	client, ok := f.clients[in.ClientID]
	ref, browser := secretBytes(in.Ref), secretBytes(in.BrowserBinding)
	if !ok || ref == nil || browser == nil {
		return value, contract.ErrUnauthenticated
	}
	scope := f.scope
	scope.ClientID = client.ClientID
	key := FlowKey{scope, digest(ref), digest(browser)}
	switch in.Step {
	case CancelStep:
		if err := f.deps.Store.Cancel(ctx, key); err != nil {
			return value, err
		}
		return Result[T]{Kind: "cancelled"}, contract.CheckCancellation(ctx)
	case PasswordStep, RegistrationStep, VerifyEmailStep, RecoveryStep, ResetPasswordStep, FederationStep, CallbackStep:
	default:
		return value, contract.ErrInvalidArgument
	}
	record, err := f.deps.Store.Claim(ctx, key, in.Step)
	if err != nil {
		return value, err
	}
	if record.Step != in.Step || record.ExpiresAt <= f.now() {
		return value, contract.ErrUnauthenticated
	}
	state, err := unseal(f.sealer, key, record)
	if err != nil {
		return value, err
	}
	target := PolicyScope{scope, state.WorkspaceID, state.Intent}
	policy, stamp, err := f.policy(ctx, target)
	if err != nil {
		return value, err
	}
	if stamp != state.PolicyStamp || (policy.SSO != nil && state.Method != SSO) {
		return value, contract.ErrUnauthenticated
	}
	return f.run(ctx, turn{key, record.ExpiresAt, state, target, client, policy}, in)
}

func progress(step Step, ref string, expiresAt int64, location string) (Progress, error) {
	value := Progress{Kind: "challenge", Step: step, Ref: ref, ExpiresAt: expiresAt}
	if step == CallbackStep || step == FederationStep {
		if location == "" {
			return Progress{}, contract.ErrUnavailable
		}
		value.Kind, value.URL = "redirect", location
	}
	return value, nil
}

func (f *Flow[T]) fresh(ctx context.Context, expiresAt int64) error {
	if err := contract.CheckCancellation(ctx); err != nil {
		return err
	}
	if f.now() >= expiresAt {
		return contract.ErrUnauthenticated
	}
	return nil
}

func (f *Flow[T]) next(ctx context.Context, t turn, step Step, location string) (Result[T], error) {
	if err := f.fresh(ctx, t.expiresAt); err != nil {
		return Result[T]{}, err
	}
	ref := secret()
	key := t.key
	key.RefDigest = digest(secretBytes(ref))
	record, err := seal(f.sealer, key, step, t.expiresAt, t.state)
	if err != nil {
		return Result[T]{}, err
	}
	if err := f.deps.Store.Settle(ctx, t.key, &Next{key, record}); err != nil {
		return Result[T]{}, err
	}
	if err := f.fresh(ctx, t.expiresAt); err != nil {
		return Result[T]{}, err
	}
	value, err := progress(step, ref, t.expiresAt, location)
	return Result[T]{Kind: value.Kind, Progress: &value}, err
}

func (f *Flow[T]) authorization(client ClientRegistration, state flowState, policy Policy) (string, error) {
	flow := secretBytes(state.Flow)
	if flow == nil {
		return "", contract.ErrUnavailable
	}
	return f.deps.Provider.AuthorizationURL(client, Authorization{state.State, digest(flow), state.Challenge, policy.OrganizationID})
}

func (f *Flow[T]) password(ctx context.Context, t turn, in PasswordInput) (Result[T], error) {
	if !humanText(in.Password, 1024) || (in.Subject == "" && !humanText(in.Identifier, 512)) {
		return Result[T]{}, contract.ErrUnauthenticated
	}
	authURL, err := f.authorization(t.client, t.state, t.policy)
	if err != nil {
		return Result[T]{}, err
	}
	in.AuthorizationURL, in.Client, in.State, in.OrganizationID = authURL, t.client, t.state.State, t.policy.OrganizationID
	result, err := f.deps.Provider.Password(ctx, in)
	if err != nil {
		return Result[T]{}, err
	}
	t.state.Session = &result.Session
	return f.callback(ctx, t, result.URL)
}

func (f *Flow[T]) callback(ctx context.Context, t turn, location string) (Result[T], error) {
	values, err := callback(location, t.client.RedirectURI, t.state.State, t.scope.Issuer)
	code := one(values, "code")
	if err != nil || !visible(code, 4096) {
		return Result[T]{}, contract.ErrUnauthenticated
	}
	t.state.CodeDigest = digest([]byte(code))
	return f.next(ctx, t, CallbackStep, location)
}

func (f *Flow[T]) run(ctx context.Context, t turn, in AdvanceInput) (Result[T], error) {
	if err := f.fresh(ctx, t.expiresAt); err != nil {
		return Result[T]{}, err
	}
	switch in.Step {
	case PasswordStep:
		return f.password(ctx, t, PasswordInput{Identifier: in.Identifier, Password: in.Password})
	case FederationStep:
		if t.policy.SSO == nil || t.state.AuthRequestID == "" || t.state.IntentID == "" || t.state.AuthorizationURL == "" {
			return Result[T]{}, contract.ErrUnauthenticated
		}
		result, err := f.deps.Provider.FinishFederation(ctx, FederationFinish{
			PreparedFederation: PreparedFederation{t.state.AuthRequestID, t.state.IntentID, t.state.AuthorizationURL},
			State:              t.state.State, CallbackURL: in.CallbackURL, Policy: *t.policy.SSO, Client: t.client,
		})
		if err != nil {
			return Result[T]{}, err
		}
		t.state.Session, t.state.UpstreamSubject = &result.Session, result.UpstreamSubject
		return f.callback(ctx, t, result.URL)
	case RegistrationStep:
		if t.state.Method != Register || emailDomain(in.Email) == "" || !humanText(in.GivenName, 128) ||
			!humanText(in.FamilyName, 128) || !humanText(in.Password, 1024) {
			return Result[T]{}, contract.ErrUnauthenticated
		}
		subject, err := f.deps.Provider.Register(ctx, RegistrationInput{in.Email, in.GivenName, in.FamilyName, in.Password})
		if err != nil {
			return Result[T]{}, err
		}
		t.state.Subject = subject
		return f.next(ctx, t, VerifyEmailStep, "")
	case VerifyEmailStep:
		if !identifier(t.state.Subject, 128) || !visible(in.Code, 512) || !humanText(in.Password, 1024) {
			return Result[T]{}, contract.ErrUnauthenticated
		}
		if err := f.deps.Provider.VerifyEmail(ctx, t.state.Subject, in.Code); err != nil {
			return Result[T]{}, err
		}
		if err := f.fresh(ctx, t.expiresAt); err != nil {
			return Result[T]{}, err
		}
		return f.password(ctx, t, PasswordInput{Subject: t.state.Subject, Password: in.Password})
	case RecoveryStep:
		if !humanText(in.Identifier, 512) {
			return Result[T]{}, contract.ErrUnauthenticated
		}
		subject, err := f.deps.Provider.StartRecovery(ctx, in.Identifier)
		if err != nil {
			return Result[T]{}, err
		}
		t.state.Subject = subject
		return f.next(ctx, t, ResetPasswordStep, "")
	case ResetPasswordStep:
		if !identifier(t.state.Subject, 128) || !visible(in.Code, 512) || !humanText(in.Password, 1024) {
			return Result[T]{}, contract.ErrUnauthenticated
		}
		if err := f.deps.Provider.FinishRecovery(ctx, t.state.Subject, in.Code, in.Password); err != nil {
			return Result[T]{}, err
		}
		if err := f.deps.Store.Settle(ctx, t.key, nil); err != nil {
			return Result[T]{}, err
		}
		if err := f.fresh(ctx, t.expiresAt); err != nil {
			return Result[T]{}, err
		}
		return Result[T]{Kind: "recovered"}, nil
	case CallbackStep:
		return f.complete(ctx, t, in)
	default:
		return Result[T]{}, contract.ErrInvalidArgument
	}
}

func (f *Flow[T]) admission(ctx context.Context, t turn, access ObservedAccess) (*Admission, error) {
	if t.scope.Intent != Enroll && t.policy.Enrollment.Kind != "scim-only" {
		return nil, nil
	}
	plan, err := evaluateEnrollment(ctx, f.deps, t.scope, access, t.policy, t.state.InvitationRef, f.now)
	outcome := "eligible"
	if errors.Is(err, contract.ErrForbidden) || errors.Is(err, contract.ErrUnauthenticated) {
		outcome = "denied"
	} else if err != nil {
		outcome = "unavailable"
	}
	audit, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	if err := f.deps.AuditEnrollment(audit, EnrollmentAudit{t.scope, access.VerifiedIdentity, t.policy.Revision, t.policy.Enrollment.Kind, outcome}); err != nil {
		return nil, contract.ErrAuditUnavailable
	}
	if contract.CheckCancellation(audit) != nil {
		return nil, contract.ErrAuditUnavailable
	}
	return plan, err
}

func (f *Flow[T]) complete(ctx context.Context, t turn, in AdvanceInput) (zero Result[T], err error) {
	values, err := callback(in.CallbackURL, t.client.RedirectURI, t.state.State, t.scope.Issuer)
	code := one(values, "code")
	verifier := in.Verifier
	if t.client.Profile == "browser" {
		if verifier != "" {
			return zero, contract.ErrUnauthenticated
		}
		verifier = t.state.Verifier
	}
	if err != nil || !visible(code, 4096) || digest([]byte(code)) != t.state.CodeDigest ||
		!verifierPattern.MatchString(verifier) || subtle.ConstantTimeCompare([]byte(pkce(verifier)), []byte(t.state.Challenge)) != 1 ||
		t.state.Session == nil || secretBytes(t.state.Flow) == nil {
		return zero, contract.ErrUnauthenticated
	}
	session := t.state.Session
	nonce := digest(secretBytes(t.state.Flow))
	tokens, err := f.deps.Provider.Exchange(ctx, ExchangeInput{t.client, code, nonce, verifier,
		identity.FederatedSessionBinding{Subject: session.Subject, SessionID: session.SessionID, VerifiedAt: session.VerifiedAt}})
	if err != nil {
		return zero, err
	}
	access, err := f.deps.Provider.Observe(ctx, tokens.AccessToken, t.client.ClientID)
	if err != nil {
		return zero, err
	}
	if err := f.fresh(ctx, t.expiresAt); err != nil {
		return zero, err
	}
	authenticatedAt := tokens.AuthenticatedAt
	if tokens.Identity.Issuer != t.scope.Issuer || tokens.Identity.Subject != session.Subject ||
		access.VerifiedIdentity != tokens.Identity || access.ClientID != t.client.ClientID ||
		!access.Active || access.Kind != binding.HumanEvidence || !slices.Contains(access.Audience, t.scope.Audience) ||
		!timestamp(access.ExpiresAt) || access.ExpiresAt <= f.now() || !timestamp(authenticatedAt) ||
		authenticatedAt > f.now() || authenticatedAt != session.VerifiedAt/1000*1000 ||
		(t.policy.OrganizationID != "" && access.OrganizationID != t.policy.OrganizationID) {
		return zero, contract.ErrUnauthenticated
	}
	var enterprise *contract.EnterpriseEvidence
	if p := t.policy.SSO; p != nil {
		if !humanText(t.state.UpstreamSubject, 4096) || t.scope.WorkspaceID == "" {
			return zero, contract.ErrUnauthenticated
		}
		target := contract.EnterpriseScope{ProductID: t.scope.ProductID, Environment: t.scope.Environment,
			Issuer: t.scope.Issuer, Subject: access.Subject, ClientID: t.client.ClientID, TenantID: t.scope.WorkspaceID,
			OrganizationID: p.OrganizationID, PolicyVersion: p.PolicyVersion, ProviderID: p.ProviderID, Protocol: p.Protocol}
		enterprise = &contract.EnterpriseEvidence{EnterpriseScope: target, UpstreamSubject: t.state.UpstreamSubject,
			ProviderSessionID: session.SessionID, AuthTime: authenticatedAt, VerifiedAt: session.VerifiedAt}
		if err := contract.ValidateEnterpriseEvidence(enterprise, target, f.now(), p.MaxAgeMS); err != nil {
			return zero, err
		}
	}
	if t.state.Method == Register && emailDomain(access.VerifiedEmail) == "" {
		return zero, contract.ErrUnauthenticated
	}
	admission, err := f.admission(ctx, t, access)
	if err != nil {
		return zero, err
	}
	if _, stamp, err := f.policy(ctx, t.scope); err != nil {
		return zero, err
	} else if stamp != t.state.PolicyStamp {
		return zero, contract.ErrUnauthenticated
	}
	if err := f.fresh(ctx, t.expiresAt); err != nil {
		return zero, err
	}
	if err := f.deps.Store.Settle(ctx, t.key, nil); err != nil {
		return zero, err
	}
	if err := f.fresh(ctx, t.expiresAt); err != nil {
		return zero, err
	}
	completed, err := f.deps.Complete(ctx, Completion{
		Scope: t.scope, PolicyStamp: t.state.PolicyStamp, FlowExpiresAt: t.expiresAt, ProviderSession: *session, Flow: t.state.Flow, Evidence: binding.Evidence{
			Issuer: access.Issuer, Subject: access.Subject, Kind: access.Kind, ClientID: access.ClientID,
			Audience: access.Audience, Active: access.Active, ExpiresAt: access.ExpiresAt,
			Source: binding.AuthorizationCode, FlowDigest: nonce, ProofID: digest([]byte(code)),
		},
		AuthenticatedAt: authenticatedAt, AccessToken: tokens.AccessToken, RefreshToken: tokens.RefreshToken,
		EnterpriseEvidence: enterprise, Admission: admission,
	})
	if err != nil {
		return zero, err
	}
	if err := f.fresh(ctx, t.expiresAt); err != nil {
		return zero, err
	}
	if access.ExpiresAt <= f.now() {
		return zero, contract.ErrUnauthenticated
	}
	return Result[T]{Kind: "completed", Session: completed}, nil
}
