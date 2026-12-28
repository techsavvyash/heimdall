package signin

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/techsavvyash/heimdall/sdk/go/internal/binding"
	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

const started int64 = 1700000000000
const issuer = "https://issuer.example"
const subject = "person-a"
const organization = "directory-a"

var scope = binding.Scope{ProductID: "ledger", Environment: "test", Issuer: issuer, Audience: "ledger"}
var registrations = []ClientRegistration{
	{Profile: "browser", ClientID: "web", ClientSecret: "known", RedirectURI: "https://ledger.example/callback"},
	{Profile: "native", ClientID: "mobile", RedirectURI: "com.ledger.app:/callback"},
	{Profile: "cli", ClientID: "console", RedirectURI: "http://127.0.0.1:49152/callback"},
}

type fixture struct {
	Flows      []struct{ Name, Profile, Outcome string }
	Admissions []struct {
		Name, Mode, Outcome string
		Roles               []string
	}
	SCIMGrantKeys []struct {
		Name, ActivationID, ExternalID, IdempotencyKey string
		Roles                                          []string
	}
	PasswordEmail []struct {
		Name, Outcome          string
		Registration, Verified bool
	}
}

func loadFixture(t *testing.T) fixture {
	t.Helper()
	encoded, err := os.ReadFile("../../../../contracts/fixtures/headless-sign-in.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases fixture
	if err := json.Unmarshal(encoded, &cases); err != nil {
		t.Fatal(err)
	}
	if len(cases.Flows) == 0 || len(cases.Admissions) == 0 || len(cases.PasswordEmail) == 0 || len(cases.SCIMGrantKeys) == 0 {
		t.Fatal("missing shared sign-in vectors")
	}
	return cases
}

type memoryFlow struct {
	key     FlowKey
	step    StoredStep
	claimed bool
}

type memoryStore struct {
	mu   sync.Mutex
	rows map[string]memoryFlow
	now  func() int64
}

func (s *memoryStore) current(ctx context.Context, key FlowKey) (memoryFlow, error) {
	if err := contract.CheckCancellation(ctx); err != nil {
		return memoryFlow{}, err
	}
	row, exists := s.rows[key.RefDigest]
	if !exists || row.key != key || row.step.ExpiresAt <= s.now() {
		return memoryFlow{}, contract.ErrUnauthenticated
	}
	return row, nil
}

func (s *memoryStore) Start(ctx context.Context, key FlowKey, step StoredStep) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := contract.CheckCancellation(ctx); err != nil {
		return err
	}
	s.rows[key.RefDigest] = memoryFlow{key: key, step: step}
	return nil
}

func (s *memoryStore) Claim(ctx context.Context, key FlowKey, step Step) (StoredStep, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	row, err := s.current(ctx, key)
	if err != nil {
		return StoredStep{}, err
	}
	if row.claimed || row.step.Step != step {
		return StoredStep{}, contract.ErrUnauthenticated
	}
	row.claimed = true
	s.rows[key.RefDigest] = row
	return row.step, nil
}

func (s *memoryStore) Settle(ctx context.Context, key FlowKey, next *Next) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	row, err := s.current(ctx, key)
	if err != nil {
		return err
	}
	if !row.claimed {
		return contract.ErrUnauthenticated
	}
	delete(s.rows, key.RefDigest)
	if next != nil {
		s.rows[next.Key.RefDigest] = memoryFlow{key: next.Key, step: next.Step}
	}
	return nil
}

func (s *memoryStore) Cancel(ctx context.Context, key FlowKey) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, err := s.current(ctx, key); err != nil {
		return err
	}
	delete(s.rows, key.RefDigest)
	return nil
}

type fakeProvider struct {
	name          string
	exchanges     atomic.Int64
	entered, wait chan struct{}
}

func (*fakeProvider) SupportsRegistration() bool { return true }
func (*fakeProvider) SupportsRecovery() bool     { return true }
func (*fakeProvider) SupportsFederation() bool   { return true }
func (*fakeProvider) AuthorizationURL(_ ClientRegistration, _ Authorization) (string, error) {
	return issuer + "/authorize", nil
}
func (*fakeProvider) Password(_ context.Context, in PasswordInput) (ProviderRedirect, error) {
	return ProviderRedirect{URL: in.Client.RedirectURI + "?code=bound&state=" + in.State,
		Session: ProviderSession{subject, "provider-session", started}}, nil
}
func (*fakeProvider) StartFederation(_ context.Context, in FederationStart) (PreparedFederation, error) {
	return PreparedFederation{"request", "intent", "https://idp.example/signin?state=" + in.State}, nil
}
func (*fakeProvider) FinishFederation(_ context.Context, in FederationFinish) (ProviderRedirect, error) {
	return ProviderRedirect{URL: in.Client.RedirectURI + "?code=bound&state=" + in.State,
		Session: ProviderSession{subject, "provider-session", started}, UpstreamSubject: "external"}, nil
}
func (p *fakeProvider) Exchange(_ context.Context, _ ExchangeInput) (LoginTokens, error) {
	p.exchanges.Add(1)
	if p.name == "cancel-in-flight" {
		close(p.entered)
		<-p.wait
	}
	return LoginTokens{VerifiedIdentity{issuer, subject}, started, "private-access", "private-refresh"}, nil
}

func verifiedAccess(clientID string) ObservedAccess {
	return ObservedAccess{
		VerifiedIdentity: VerifiedIdentity{issuer, subject}, ClientID: clientID,
		OrganizationID: organization, VerifiedEmail: "user@Example.com", Audience: []string{scope.Audience},
		Kind: binding.HumanEvidence, Active: true, ExpiresAt: started + 10000,
	}
}

func (p *fakeProvider) Observe(_ context.Context, _, clientID string) (ObservedAccess, error) {
	result := verifiedAccess(clientID)
	switch p.name {
	case "provider-inactive":
		return ObservedAccess{}, contract.ErrUnauthenticated
	case "wrong-signed-client":
		result.ClientID = "different"
	case "strict-other-directory":
		result.OrganizationID = "directory-b"
	}
	return result, nil
}
func (*fakeProvider) Register(context.Context, RegistrationInput) (string, error) {
	return subject, nil
}
func (*fakeProvider) VerifyEmail(context.Context, string, string) error            { return nil }
func (*fakeProvider) StartRecovery(context.Context, string) (string, error)        { return subject, nil }
func (*fakeProvider) FinishRecovery(context.Context, string, string, string) error { return nil }

type harness struct {
	flow        *Flow[string]
	provider    *fakeProvider
	completions chan Completion
	audits      chan EnrollmentAudit
	invitations atomic.Int64
	now         atomic.Int64
	revision    string
}

func fake(t *testing.T, name string) *harness {
	t.Helper()
	h := &harness{
		provider:    &fakeProvider{name: name, entered: make(chan struct{}), wait: make(chan struct{})},
		completions: make(chan Completion, 2), audits: make(chan EnrollmentAudit, 2), revision: "current",
	}
	h.now.Store(started)
	policy := Policy{Methods: []Method{Password}, Enrollment: Enrollment{Kind: "public"}}
	if strings.HasPrefix(name, "strict-") {
		protocol := "saml"
		if name == "strict-oidc" {
			protocol = "oidc"
		}
		policy.Methods = []Method{Password, SSO}
		policy.SSO = &SSOPolicy{organization, "configured", "published", protocol, 10000}
	}
	switch name {
	case "strict-invitation-bypass":
		policy.Enrollment = Enrollment{Kind: "invitation-only", Roles: []string{"viewer"}}
	case "late-scim-unmapped":
		policy.Enrollment = Enrollment{Kind: "scim-only", OrganizationID: organization, RuleID: "mapping", Roles: []string{"viewer"}}
	case "register":
		policy.AllowRegistration = true
	case "recover":
		policy.AllowRecovery = true
	}
	var err error
	h.flow, err = New(Config{ProductID: scope.ProductID, Environment: scope.Environment, Issuer: issuer, Audience: scope.Audience,
		Clients: registrations, FlowKey: [32]byte{1}, FlowLifetimeMS: 1000}, Dependencies[string]{
		Store:    &memoryStore{rows: map[string]memoryFlow{}, now: h.now.Load},
		Provider: h.provider,
		Policy: func(_ context.Context, _ PolicyScope) (Policy, error) {
			p := policy
			p.Revision = h.revision
			return p, nil
		},
		BeginBinding: func(_ context.Context, _ binding.Scope) (binding.Flow, error) {
			return binding.Flow{Flow: secret()}, nil
		},
		Complete: func(_ context.Context, in Completion) (string, error) {
			h.completions <- in
			return in.Evidence.Subject, nil
		},
		AuditEnrollment: func(_ context.Context, in EnrollmentAudit) error { h.audits <- in; return nil },
		VerifyInvitation: func(_ context.Context, _ PolicyScope, _ string, _ VerifiedIdentity) (*Invitation, error) {
			h.invitations.Add(1)
			return nil, contract.ErrForbidden
		},
		ReadDirectory: func(_ context.Context, _ PolicyScope, _, _ string) (DirectoryObservation, error) {
			return DirectoryObservation{Issuer: issuer, OrganizationID: organization, Subject: subject, State: "missing"}, nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	h.flow.now = h.now.Load
	return h
}

func resultCode[T any](got Result[T], err error) string {
	if err != nil {
		return err.Error()
	}
	return got.Kind
}

func runVector(t *testing.T, h *harness, name, profile string) (Result[string], error) {
	t.Helper()
	ctx := t.Context()
	var client ClientRegistration
	for _, registered := range registrations {
		if registered.Profile == profile {
			client = registered
		}
	}
	input := BeginInput{ClientID: client.ClientID, BrowserBinding: secret(), Intent: SignIn, WorkspaceID: "target"}
	var zero Result[string]
	var pair PKCE
	if profile != "browser" {
		var err error
		pair, err = NewPKCE()
		if err != nil {
			t.Fatal(err)
		}
		input.CodeChallenge = pair.CodeChallenge
	}
	switch name {
	case "registration-disabled":
		input.Intent, input.Method = Enroll, Register
	case "recovery-disabled":
		input.Intent, input.CodeChallenge = Recover, ""
	case "unsupported-sms":
		input.Method = "sms"
	case "strict-fallback":
		input.Method = Password
	case "strict-invitation-bypass":
		input.Intent, input.Method, input.InvitationRef = Enroll, Password, "invite"
	}
	begin, err := h.flow.Begin(ctx, input)
	if err != nil {
		return zero, err
	}
	advance := AdvanceInput{ClientID: input.ClientID, BrowserBinding: input.BrowserBinding, Ref: begin.Ref,
		Step: PasswordStep, Identifier: "person", Password: "private-password"}
	if begin.Step == FederationStep {
		advance.Step, advance.CallbackURL = FederationStep, "https://ledger.example/federation"
	}
	next, err := h.flow.Advance(ctx, advance)
	if err != nil {
		return zero, err
	}
	if next.Kind != "redirect" || next.Progress == nil || next.Progress.Ref == advance.Ref {
		t.Fatal("expected a rotated callback redirect")
	}
	if _, err := h.flow.Advance(ctx, advance); !errors.Is(err, contract.ErrUnauthenticated) {
		t.Fatalf("past transition replay: %v", err)
	}
	callback := AdvanceInput{ClientID: input.ClientID, BrowserBinding: input.BrowserBinding, Ref: next.Progress.Ref,
		Step: CallbackStep, CallbackURL: next.Progress.URL}
	callback.Verifier = pair.Verifier
	cancel := AdvanceInput{ClientID: input.ClientID, BrowserBinding: input.BrowserBinding, Ref: next.Progress.Ref, Step: CancelStep}
	switch name {
	case "wrong-verifier":
		other, err := NewPKCE()
		if err != nil {
			t.Fatal(err)
		}
		callback.Verifier = other.Verifier
	case "wrong-state":
		parts := strings.SplitN(callback.CallbackURL, "&state=", 2)
		callback.CallbackURL = parts[0] + "&state=mismatch"
	case "wrong-redirect":
		callback.CallbackURL = strings.Replace(callback.CallbackURL, ":49152/", ":49153/", 1)
	case "wrong-client":
		callback.ClientID = "web"
	case "wrong-browser":
		callback.BrowserBinding = secret()
	case "expired":
		h.now.Add(1000)
	case "policy-changed":
		h.revision = "updated"
	case "cancel":
		got, err := h.flow.Advance(ctx, cancel)
		if _, replay := h.flow.Advance(ctx, callback); !errors.Is(replay, contract.ErrUnauthenticated) {
			t.Fatalf("cancelled flow replay: %v", replay)
		}
		return got, err
	case "cancel-in-flight":
		done := make(chan error, 1)
		go func() { _, err := h.flow.Advance(ctx, callback); done <- err }()
		<-h.provider.entered
		if _, err := h.flow.Advance(ctx, cancel); err != nil {
			close(h.provider.wait)
			t.Fatal(err)
		}
		close(h.provider.wait)
		return zero, <-done
	case "concurrent-replay":
		outcomes := make(chan string, 2)
		for range 2 {
			go func() { outcomes <- resultCode(h.flow.Advance(ctx, callback)) }()
		}
		first, second := <-outcomes, <-outcomes
		if first == second || (first != "completed" && second != "completed") {
			t.Fatalf("expected one callback success: %s, %s", first, second)
		}
		if first != "completed" {
			return zero, fmt.Errorf("%s", first)
		}
		return zero, fmt.Errorf("%s", second)
	case "replay":
		if got := resultCode(h.flow.Advance(ctx, callback)); got != "completed" {
			t.Fatalf("first callback: %s", got)
		}
	}
	return h.flow.Advance(ctx, callback)
}

func TestSharedFlows(t *testing.T) {
	for _, vector := range loadFixture(t).Flows {
		t.Run(vector.Name, func(t *testing.T) {
			h := fake(t, vector.Name)
			if got := resultCode(runVector(t, h, vector.Name, vector.Profile)); got != vector.Outcome {
				t.Fatalf("outcome = %s, want %s", got, vector.Outcome)
			}
			wantCompletion := vector.Outcome == "completed" || vector.Name == "replay" || vector.Name == "concurrent-replay"
			if wantCompletion != (len(h.completions) == 1) || h.invitations.Load() != 0 {
				t.Fatalf("unexpected effects: completions=%d invitations=%d", len(h.completions), h.invitations.Load())
			}
			if wantCompletion {
				completion := <-h.completions
				if completion.Evidence.Subject != subject || completion.AuthenticatedAt != started ||
					completion.Evidence.Source != binding.AuthorizationCode ||
					(strings.HasPrefix(vector.Name, "strict-") != (completion.EnterpriseEvidence != nil)) {
					t.Fatal("unexpected binding completion evidence")
				}
			}
			switch vector.Name {
			case "wrong-verifier", "wrong-redirect", "wrong-state", "wrong-client", "wrong-browser", "policy-changed":
				if h.provider.exchanges.Load() > 0 {
					t.Fatal("invalid callback reached token endpoint")
				}
			case "late-scim-unmapped":
				if len(h.audits) != 1 || (<-h.audits).Outcome != "denied" {
					t.Fatal("missing enrollment refusal audit")
				}
			}
		})
	}
}

func TestSharedEnrollments(t *testing.T) {
	for _, vector := range loadFixture(t).Admissions {
		t.Run(vector.Name, func(t *testing.T) {
			const workspace = "target"
			in := Policy{Revision: "current", Methods: []Method{Password}, Enrollment: Enrollment{Kind: vector.Mode}}
			evidence := verifiedAccess("web")
			e := &in.Enrollment
			switch e.Kind {
			case "invitation-only":
				e.Roles = []string{"editor", "viewer"}
			case "scim-only":
				e.OrganizationID, e.RuleID, e.Roles = organization, "mapping", []string{"viewer"}
			case "verified-domain":
				expires := started + 1000
				if vector.Name == "domain-expired" {
					expires = started
				}
				e.Domains = []Domain{{"example.com", "viewer", "mapping", expires}}
			}
			switch vector.Name {
			case "public-unverified":
				evidence.VerifiedEmail = ""
			case "domain-subdomain":
				evidence.VerifiedEmail = "user@sub.example.com"
			}
			policy, _, err := normalizePolicy(in, workspace)
			if err != nil {
				t.Fatal(err)
			}
			deps := Dependencies[string]{
				VerifyInvitation: func(_ context.Context, _ PolicyScope, _ string, _ VerifiedIdentity) (*Invitation, error) {
					i := &Invitation{"invitation", workspace, evidence.VerifiedIdentity, started + 1000, []string{"viewer"}}
					switch vector.Name {
					case "invitation-wrong-workspace":
						i.WorkspaceID = "elsewhere"
					case "invitation-wrong-recipient":
						i.Recipient.Subject = "other"
					case "invitation-stale":
						i.ExpiresAt = started
					case "invitation-role":
						i.Roles = []string{"owner"}
					}
					return i, nil
				},
				ReadDirectory: func(_ context.Context, _ PolicyScope, _, _ string) (DirectoryObservation, error) {
					d := DirectoryObservation{Issuer: issuer, OrganizationID: organization, Subject: subject, State: "active", ExternalID: "scim-user", ActivationID: "approved-1"}
					switch vector.Name {
					case "scim-other-organization":
						d.OrganizationID = "other"
					case "scim-inactive":
						d.State = "inactive"
					case "scim-missing-activation":
						d.ActivationID = ""
					case "scim-unmapped":
						d.ExternalID = ""
					}
					return d, nil
				},
			}
			target := PolicyScope{Scope: scope, WorkspaceID: workspace, Intent: Enroll}
			target.ClientID = "web"
			decide := func() (*Admission, error) {
				return evaluateEnrollment(t.Context(), deps, target, evidence, policy, "opaque-invite", func() int64 { return started })
			}
			plan, err := decide()
			got := "eligible"
			if err != nil {
				got = err.Error()
			}
			if got != vector.Outcome {
				t.Fatalf("admission = %s, want %s", got, vector.Outcome)
			}
			if plan != nil && (plan.Kind != vector.Mode || strings.Join(plan.Roles, ",") != strings.Join(vector.Roles, ",")) {
				t.Fatalf("unexpected grant rule: %#v", plan)
			}
			if plan != nil && plan.Kind == "invitation-only" && plan.ValidUntil != started+1000 {
				t.Fatal("lost invitation expiry")
			}
			if plan != nil && plan.Kind == "verified-domain" && plan.ValidUntil != started+1000 {
				t.Fatal("lost verification expiry")
			}
			if plan != nil && plan.Kind == "scim-only" && plan.ActivationID != "approved-1" {
				t.Fatal("lost directory activation")
			}
			replayed, replayErr := decide()
			if !reflect.DeepEqual(plan, replayed) || !errors.Is(err, replayErr) {
				t.Fatal("decision was not stable")
			}
		})
	}
}

func TestSCIMGrantKeys(t *testing.T) {
	for _, item := range loadFixture(t).SCIMGrantKeys {
		t.Run(item.Name, func(t *testing.T) {
			target := PolicyScope{Scope: scope, WorkspaceID: "target", Intent: Enroll}
			target.ClientID = "web"
			deps := Dependencies[string]{ReadDirectory: func(context.Context, PolicyScope, string, string) (DirectoryObservation, error) {
				return DirectoryObservation{Issuer: issuer, OrganizationID: organization, Subject: subject, State: "active", ExternalID: item.ExternalID, ActivationID: item.ActivationID}, nil
			}}
			policy := Policy{Revision: "current", Methods: []Method{Password}, Enrollment: Enrollment{Kind: "scim-only", OrganizationID: organization, RuleID: "mapping", Roles: item.Roles}}
			plan, err := evaluateEnrollment(t.Context(), deps, target, verifiedAccess("web"), policy, "", func() int64 { return started })
			if err != nil || plan == nil || plan.IdempotencyKey != item.IdempotencyKey || plan.ActivationID != item.ActivationID || !reflect.DeepEqual(item.Roles, plan.Roles) {
				t.Fatalf("unexpected activation grant: %#v, %v", plan, err)
			}
		})
	}
}
