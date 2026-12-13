package delegation

import "context"

type Scope struct {
	ProductID   string `json:"productId"`
	Environment string `json:"environment"`
	WorkspaceID string `json:"workspaceId"`
}

type ActorRef struct {
	Kind    string `json:"kind"`
	Issuer  string `json:"issuer"`
	Subject string `json:"subject"`
}

// Target distinguishes a workspace permission from the same permission on one resource. ResourceID is the immutable SDK incarnation ID.
type Target struct {
	Permission   string `json:"permission"`
	ResourceType string `json:"resourceType,omitempty"`
	ResourceID   string `json:"resourceId,omitempty"`
}

type Mode string

const (
	Independent Mode = "independent"
	Delegated   Mode = "delegated"
	Instructed  Mode = "instructed"
)

type ExecutionEvidence struct {
	Executor    ActorRef `json:"executor"`
	ClientID    string   `json:"clientId"`
	Audience    string   `json:"audience"`
	ExecutionID string   `json:"executionId"`
	Mode        Mode     `json:"mode"`
	AuthorityID string   `json:"authorityId,omitempty"`
	ProofDigest string   `json:"proofDigest"`
}

type Caller struct {
	Actor     ActorRef
	ClientID  string
	Audience  string
	Execution *ExecutionEvidence
}

type Limits struct {
	MaxDepth      int   `json:"maxDepth"`
	MaxLifetimeMS int64 `json:"maxLifetimeMs"`
}

type EngineOptions struct {
	Delegation   *Limits
	Now          func() int64
	IssuingAgent func(context.Context, ExecutionEvidence) (bool, error)
}

type AuthorityCheck struct {
	Purpose   string
	Actor     ActorRef
	Subject   ActorRef
	Authority ActorRef
	Recipient *ActorRef
	// Initiator identifies the verified requester of an instructed exercise.
	Initiator *ActorRef
	ClientID  string
	Audience  string
	Target    Target
}

type LiveAuthority interface {
	// Eligibility returns zero for an ineligible identity. Both ports enforce
	// the current workspace gate and preserve authoritative read failures.
	Eligibility(ctx context.Context, scope Scope, actor ActorRef) (int64, error)
	Check(ctx context.Context, scope Scope, check AuthorityCheck) (bool, error)
}

type CreateGrant struct {
	OperationID       string
	GrantID           string
	Caller            Caller
	Recipient         ActorRef
	Targets           []Target
	ExpiresAt         int64
	AllowRedelegation bool
}

type RevokeGrant struct {
	OperationID      string
	GrantID          string
	Caller           Caller
	ExpectedRevision int64
}

type RestrictGrant struct {
	RevokeGrant
	Targets           []Target
	ExpiresAt         int64
	AllowRedelegation bool
}

type AuthorizeInstruction struct {
	OperationID   string
	InstructionID string
	Caller        Caller
	Executor      ActorRef
	Target        Target
	ExpiresAt     int64
}

type BindExecution struct {
	OperationID string
	Evidence    ExecutionEvidence
	Targets     []Target
	ExpiresAt   int64
}

type RecordReference struct {
	ID       string `json:"id"`
	Revision int64  `json:"revision"`
}

type OperationReceipt struct {
	RecordReference
	Kind string `json:"kind"`
}

type ExecutionContext struct {
	ExecutionID   string
	Mode          Mode
	Actor         ActorRef
	Authority     ActorRef
	Initiator     *ActorRef
	ClientID      string
	Audience      string
	ExpiresAt     int64
	GrantLineage  []RecordReference
	InstructionID string
}

type stateHeader struct {
	RecordReference
	FormatVersion int    `json:"formatVersion"`
	Kind          string `json:"kind"`
	IssuedAt      int64  `json:"issuedAt"`
	ExpiresAt     int64  `json:"expiresAt"`
}

func (h stateHeader) header() stateHeader { return h }

type Participant struct {
	Actor      ActorRef `json:"actor"`
	Generation int64    `json:"generation"`
}

type GrantRecord struct {
	stateHeader
	Grantor           Participant      `json:"grantor"`
	Recipient         Participant      `json:"recipient"`
	ClientID          string           `json:"clientId"`
	Audience          string           `json:"audience"`
	Targets           []Target         `json:"targets"`
	AllowRedelegation bool             `json:"allowRedelegation"`
	Parent            *RecordReference `json:"parent,omitempty"`
	IssuerExecution   *RecordReference `json:"issuerExecution,omitempty"`
	Revoked           bool             `json:"revoked"`
}

type InstructionRecord struct {
	stateHeader
	Initiator       Participant      `json:"initiator"`
	Executor        Participant      `json:"executor"`
	ClientID        string           `json:"clientId"`
	Audience        string           `json:"audience"`
	Target          Target           `json:"target"`
	IssuerExecution *RecordReference `json:"issuerExecution,omitempty"`
}

type ExecutionRecord struct {
	stateHeader
	Evidence  ExecutionEvidence `json:"evidence"`
	Executor  Participant       `json:"executor"`
	Authority ActorRef          `json:"authority"`
	Initiator *ActorRef         `json:"initiator,omitempty"`
	Reference *RecordReference  `json:"reference,omitempty"`
	Targets   []Target          `json:"targets"`
}

type StateRecord interface {
	header() stateHeader
}

type Snapshot interface {
	Grant(ctx context.Context, id string) (*GrantRecord, error)
	Instruction(ctx context.Context, id string) (*InstructionRecord, error)
	Execution(ctx context.Context, id string) (*ExecutionRecord, error)
}

type WriteSnapshot interface {
	Snapshot
	Put(ctx context.Context, record StateRecord, previousRevision int64, checkDeadline ...func() error) error
}

type Store interface {
	Read(ctx context.Context, scope Scope, action func(context.Context, Snapshot) error) error
	Write(ctx context.Context, scope Scope, operationID string, digest string,
		action func(context.Context, WriteSnapshot) (OperationReceipt, error)) (OperationReceipt, error)
}
