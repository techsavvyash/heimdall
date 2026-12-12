// Package binding persists authentication bindings supplied by a trusted
// exchange or management adapter. It does not authenticate provider tokens.
package binding

type Scope struct {
	ProductID   string `json:"productId"`
	Environment string `json:"environment"`
	Issuer      string `json:"issuer"`
	Audience    string `json:"audience"`
	ClientID    string `json:"clientId"`
}

type EvidenceKind string

const (
	HumanEvidence   EvidenceKind = "human"
	MachineEvidence EvidenceKind = "machine"
)

type EvidenceSource string

const (
	AuthorizationCode EvidenceSource = "authorization_code"
	RefreshExchange   EvidenceSource = "refresh"
	MachineAssertion  EvidenceSource = "machine_assertion"
)

// Evidence contains facts from a trusted exchange after verification of
// signature, liveness, audience and the authentication flow.
type Evidence struct {
	Kind       EvidenceKind   `json:"kind"`
	Issuer     string         `json:"issuer"`
	Subject    string         `json:"subject"`
	Audience   []string       `json:"audience"`
	ClientID   string         `json:"clientId"`
	Active     bool           `json:"active"`
	ExpiresAt  int64          `json:"expiresAt"`
	Source     EvidenceSource `json:"source"`
	ProofID    string         `json:"proofId"`
	FlowDigest string         `json:"flowDigest,omitempty"`
	KeyID      string         `json:"keyId,omitempty"`
}

type FamilyKind string

const (
	HumanFamily FamilyKind = "human"
	AgentFamily FamilyKind = "agent"
)

type Family struct {
	FamilyID     string     `json:"familyId"`
	Kind         FamilyKind `json:"kind"`
	Principal    string     `json:"principal"`
	Revision     int64      `json:"revision"`
	IssuedAt     int64      `json:"issuedAt"`
	ExpiresAt    int64      `json:"expiresAt"`
	CredentialID string     `json:"credentialId,omitempty"`
	ExecutionID  string     `json:"executionId,omitempty"`
}

type Flow struct {
	Flow string `json:"flow"`
}

type IssuedFamily struct {
	Family
	Handle string `json:"handle"`
}

type ReservedRefresh struct {
	Family
	Attempt string `json:"attempt"`
}

type HumanIssue struct {
	Flow          string
	Evidence      Evidence
	ExpiresAt     int64
	RefreshDigest *string
}

type MachineIssue struct {
	Flow         string
	Evidence     Evidence
	ExpiresAt    int64
	CredentialID string
	ExecutionID  string
}

// ExecutionBinding is nil for a human flow or family.
type ExecutionBinding struct {
	CredentialID string
	ExecutionID  string
}

type FinishRefresh struct {
	Handle        string
	Attempt       string
	Evidence      Evidence
	RefreshDigest string
}

// MachineRegistration describes the authoritative provider registration read
// by the management adapter. KeyIDs contains the current provider key IDs.
type MachineRegistration struct {
	Kind    EvidenceKind `json:"kind"`
	Issuer  string       `json:"issuer"`
	Subject string       `json:"subject"`
	KeyIDs  []string     `json:"keyIds"`
}

// Management identifies an already-authorized actor and a durable operation.
type Management struct {
	Actor       string
	OperationID string
}

type BindCredential struct {
	Management
	AgentID      string
	CredentialID string
	Registration MachineRegistration
}

type RotateCredential struct {
	BindCredential
	PreviousID string
}

type Target string

const (
	TargetFamily     Target = "family"
	TargetExecution  Target = "execution"
	TargetClient     Target = "client"
	TargetCredential Target = "credential"
	TargetAgent      Target = "agent"
	TargetHuman      Target = "human"
	TargetProduct    Target = "product"
)

type RevokeBinding struct {
	Management
	TargetType Target
	TargetID   string
}

type Receipt struct {
	Revision int64 `json:"revision"`
	Replayed bool  `json:"replayed"`
}
