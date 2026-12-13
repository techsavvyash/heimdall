// Package signin implements the trusted server-side sign-in state machine.
package signin

import (
	"context"

	"github.com/techsavvyash/heimdall/sdk/go/internal/binding"
	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
	"github.com/techsavvyash/heimdall/sdk/go/internal/identity"
)

type ClientRegistration struct {
	ClientID, Profile, RedirectURI, ClientSecret string
}

type Intent string
type Method string
type Step string

const (
	SignIn            Intent = "sign-in"
	Enroll            Intent = "enroll"
	Recover           Intent = "recover"
	Password          Method = "password"
	SSO               Method = "sso"
	Register          Method = "register"
	PasswordStep      Step   = "password"
	RegistrationStep  Step   = "registration"
	VerifyEmailStep   Step   = "verify_email"
	RecoveryStep      Step   = "recovery"
	ResetPasswordStep Step   = "reset_password"
	FederationStep    Step   = "federation"
	CallbackStep      Step   = "callback"
	CancelStep        Step   = "cancel"
)

type BeginInput struct {
	ClientID, BrowserBinding, WorkspaceID, CodeChallenge, InvitationRef string
	Intent                                                              Intent
	Method                                                              Method
}

type AdvanceInput struct {
	ClientID, Ref, BrowserBinding                                                   string
	Step                                                                            Step
	Identifier, Password, Email, GivenName, FamilyName, Code, CallbackURL, Verifier string
}

type Progress struct {
	Kind      string `json:"kind"`
	Step      Step   `json:"step"`
	Ref       string `json:"ref"`
	URL       string `json:"url,omitempty"`
	ExpiresAt int64  `json:"expiresAt"`
}

type Result[T any] struct {
	Kind     string
	Progress *Progress
	Session  T
}

type Domain struct {
	Domain, Role, RuleID string
	VerifiedUntil        int64
}

type Enrollment struct {
	Kind, OrganizationID, RuleID string
	Roles                        []string
	Domains                      []Domain
}

type SSOPolicy struct {
	OrganizationID, ProviderID, PolicyVersion, Protocol string
	MaxAgeMS                                            int64
}

type Policy struct {
	Revision, OrganizationID         string
	Methods                          []Method
	AllowRegistration, AllowRecovery bool
	SSO                              *SSOPolicy
	Enrollment                       Enrollment
}

type PolicyScope struct {
	binding.Scope
	WorkspaceID string
	Intent      Intent
}

type VerifiedIdentity struct{ Issuer, Subject string }

type Invitation struct {
	InvitationID, WorkspaceID string
	Recipient                 VerifiedIdentity
	ExpiresAt                 int64
	Roles                     []string
}

type DirectoryObservation struct {
	// ActivationID identifies the approved directory activation used for enrollment.
	ActivationID                                       string
	Issuer, OrganizationID, Subject, State, ExternalID string
}

type Admission struct {
	ActivationID, ExternalIDDigest                                                          string
	ValidUntil                                                                              int64
	Kind, WorkspaceID, IdempotencyKey, PolicyRevision, InvitationID, RuleID, OrganizationID string
	Roles                                                                                   []string
}

type EnrollmentAudit struct {
	Scope                           PolicyScope
	Identity                        VerifiedIdentity
	PolicyRevision, Policy, Outcome string
}

type ObservedAccess struct {
	VerifiedIdentity
	ClientID, OrganizationID, VerifiedEmail string
	Audience                                []string
	Kind                                    binding.EvidenceKind
	Active                                  bool
	ExpiresAt                               int64
}

type Completion struct {
	ProviderSession           ProviderSession
	FlowExpiresAt             int64
	PolicyStamp               string
	Scope                     PolicyScope
	Flow                      string
	Evidence                  binding.Evidence
	AuthenticatedAt           int64
	AccessToken, RefreshToken string
	EnterpriseEvidence        *contract.EnterpriseEvidence
	Admission                 *Admission
}

type FlowKey struct {
	Scope                    binding.Scope
	RefDigest, BrowserDigest string
}

type StoredStep struct {
	Step      Step   `json:"step"`
	ExpiresAt int64  `json:"expiresAt"`
	Sealed    string `json:"sealed"`
}

type Next struct {
	Key  FlowKey
	Step StoredStep
}

type Store interface {
	Start(context.Context, FlowKey, StoredStep) error
	Claim(context.Context, FlowKey, Step) (StoredStep, error)
	Settle(context.Context, FlowKey, *Next) error
	Cancel(context.Context, FlowKey) error
}

type ProviderSession struct {
	Subject    string `json:"subject"`
	SessionID  string `json:"sessionId"`
	VerifiedAt int64  `json:"verifiedAt"`
}

type PreparedFederation struct{ AuthRequestID, IntentID, AuthorizationURL string }
type Authorization struct{ State, Nonce, Challenge, OrganizationID string }

type PasswordInput struct {
	AuthorizationURL, State, Identifier, Subject, Password, OrganizationID string
	Client                                                                 ClientRegistration
}

type FederationStart struct {
	AuthorizationURL, State string
	Policy                  SSOPolicy
}

type FederationFinish struct {
	PreparedFederation
	State, CallbackURL string
	Policy             SSOPolicy
	Client             ClientRegistration
}

type ProviderRedirect struct {
	URL, UpstreamSubject string
	Session              ProviderSession
}

type ExchangeInput struct {
	Client                ClientRegistration
	Code, Nonce, Verifier string
	Session               identity.FederatedSessionBinding
}

type LoginTokens struct {
	Identity                  VerifiedIdentity
	AuthenticatedAt           int64
	AccessToken, RefreshToken string
}

type RegistrationInput struct{ Email, GivenName, FamilyName, Password string }

type Provider interface {
	SupportsRegistration() bool
	SupportsRecovery() bool
	SupportsFederation() bool
	AuthorizationURL(ClientRegistration, Authorization) (string, error)
	Password(context.Context, PasswordInput) (ProviderRedirect, error)
	StartFederation(context.Context, FederationStart) (PreparedFederation, error)
	FinishFederation(context.Context, FederationFinish) (ProviderRedirect, error)
	Exchange(context.Context, ExchangeInput) (LoginTokens, error)
	Observe(context.Context, string, string) (ObservedAccess, error)
	Register(context.Context, RegistrationInput) (string, error)
	VerifyEmail(context.Context, string, string) error
	StartRecovery(context.Context, string) (string, error)
	FinishRecovery(context.Context, string, string, string) error
}

type Config struct {
	ProductID, Environment, Issuer, Audience, TransportProfile string
	Clients                                                    []ClientRegistration
	FlowKey                                                    [32]byte
	FlowLifetimeMS                                             int64
}

type Dependencies[T any] struct {
	Store            Store
	Provider         Provider
	Policy           func(context.Context, PolicyScope) (Policy, error)
	BeginBinding     func(context.Context, binding.Scope) (binding.Flow, error)
	Complete         func(context.Context, Completion) (T, error)
	AuditEnrollment  func(context.Context, EnrollmentAudit) error
	VerifyInvitation func(context.Context, PolicyScope, string, VerifiedIdentity) (*Invitation, error)
	ReadDirectory    func(context.Context, PolicyScope, string, string) (DirectoryObservation, error)
}
