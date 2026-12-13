package agents

import (
	"context"
	"database/sql"
)

type Scope struct {
	ProductID   string `json:"productId"`
	Environment string `json:"environment"`
	Issuer      string `json:"issuer"`
}

type WorkloadRegistration struct {
	ClientID   string `json:"clientId"`
	Audience   string `json:"audience"`
	WorkloadID string `json:"workloadId"`
	SpiffeID   string `json:"spiffeId,omitempty"`
}

type ExecutionMode string

const (
	Independent ExecutionMode = "independent"
	Delegated   ExecutionMode = "delegated"
	Instructed  ExecutionMode = "instructed"
)

type WorkloadInvocation struct {
	WorkloadRegistration
	WorkspaceID        string
	ExecutionID        string
	CredentialID       string
	Mode               ExecutionMode
	AuthorityReference string
	SenderBinding      string
	ExpiresAt          int64
}

// WorkloadVerifier is a trusted host port. It authenticates the
// application and returns one exclusively bound execution. Route parameters
// and unsigned headers cannot establish any of these facts.
type WorkloadVerifier interface {
	VerifyRegistration(context.Context, any) (WorkloadRegistration, error)
	Verify(context.Context, any) (WorkloadInvocation, error)
}

type SpiffeProof struct{ SpiffeID, SenderBinding string }

type SpiffeBinding struct {
	TrustDomain string
	Verify      func(context.Context, any) (SpiffeProof, error)
}

type Actor struct {
	Kind    string `json:"kind"`
	Issuer  string `json:"issuer"`
	Subject string `json:"subject"`
}

type VerifiedAgent struct {
	WorkloadRegistration
	Actor              Actor
	WorkspaceID        string
	ExecutionID        string
	CredentialID       string
	Mode               ExecutionMode
	AuthorityReference string
	SenderDigest       string
	ExpiresAt          int64

	owner           *Runtime
	verifyAgain     func(context.Context, assignment) (*VerifiedAgent, error)
	executionDigest string
}

type BeginResult struct {
	Flow        string `json:"flow"`
	AssertionID string `json:"assertionId"`
	Issuer      string `json:"issuer"`
}

type IssueInput struct {
	Flow, Assertion  string
	WorkloadEvidence any
}

type IssueResult struct {
	Handle    string `json:"handle"`
	ExpiresAt int64  `json:"expiresAt"`
}

type VerifyInput struct {
	Handle           string
	WorkloadEvidence any
}

type Operation string

const (
	RegisterOperation         Operation = "register"
	AddCredentialOperation    Operation = "addCredential"
	RotateCredentialOperation Operation = "rotateCredential"
	RevokeCredentialOperation Operation = "revokeCredential"
	DisableOperation          Operation = "disable"
)

type OperationTarget struct {
	OperationID     string `json:"operationId"`
	AgentSubject    string `json:"agentSubject,omitempty"`
	CredentialID    string `json:"credentialId,omitempty"`
	ProviderSubject string `json:"providerSubject,omitempty"`
	KeyID           string `json:"keyId,omitempty"`
}

type AuthorizeAgentManagement func(context.Context, string, string, OperationTarget, any) error

type ManagementInput struct {
	Actor, OperationID string
	ActorEvidence      any
}

type AgentTarget struct {
	ManagementInput
	AgentSubject string
}

type CredentialTarget struct {
	AgentTarget
	CredentialID string
}

type CredentialRegistration struct {
	AgentTarget
	ProviderSubject, KeyID string
	WorkloadEvidence       any
}

type RotationInput struct {
	CredentialRegistration
	PreviousID string
}

type Receipt struct {
	OperationTarget
	Action          Operation `json:"action"`
	Revision        int64     `json:"revision"`
	ProviderCleanup string    `json:"providerCleanup,omitempty"`
}

type IntrospectionCredentials struct{ ClientID, ClientSecret string }

type ZitadelOptions struct {
	TransportProfile, Audience, OrganizationID string
	RequireKeyExpiry                           bool
	ManagementCredential                       func(context.Context) (string, error)
	Introspection                              IntrospectionCredentials
}

type Options struct {
	Scope     Scope
	DB        *sql.DB
	Clients   []string
	Workload  WorkloadVerifier
	Spiffe    *SpiffeBinding
	Authorize AuthorizeAgentManagement
	Zitadel   ZitadelOptions
}
