// Package sessionsv06 binds backend-held provider tokens and runtime clocks to
// the authoritative authentication family. It is called by the identity facade.
package sessionsv06

import (
	"context"

	"github.com/techsavvyash/heimdall/sdk/go/internal/binding"
	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
	"github.com/techsavvyash/heimdall/sdk/go/internal/identity"
)

type Deployment struct {
	ProductID   string
	Environment string
	Issuer      string
	Audience    string
}

type ClientLimits struct {
	AbsoluteMs int64 `json:"absoluteMs"`
	IdleMs     int64 `json:"idleMs"`
}

type LimitRange struct {
	MinMs     int64
	MaxMs     int64
	DefaultMs int64
}

type WorkspaceRule struct {
	Revision            int64 `json:"revision"`
	AuthenticationAgeMs int64 `json:"authenticationAgeMs,omitempty"`
	IdleMs              int64 `json:"idleMs,omitempty"`
}

type WorkspacePolicy struct {
	AuthenticationAge *LimitRange
	Idle              *LimitRange
	Resolve           func(context.Context, binding.Scope, string) (*WorkspaceRule, error)
}

type ProviderTokens struct {
	AccessToken  string `json:"accessToken"`
	RefreshToken string `json:"refreshToken,omitempty"`
}

type LiveAccess struct {
	Issuer    string
	Subject   string
	ClientID  string
	Audience  []string
	Active    bool
	ExpiresAt int64
	Principal *identity.Principal
}

type RefreshedTokens struct {
	Evidence binding.Evidence
	Tokens   ProviderTokens
}

type CaptureRefresh func(context.Context, ProviderTokens) error

type Options struct {
	CheckSession func(context.Context, string, string, int64, bool) error
	Clients      map[string]ClientLimits
	// AgentClients only authorizes selection for the existing client cutoff command.
	AgentClients        []string
	Workspace           *WorkspacePolicy
	Cipher              *contract.RecordCipher
	VerifyAccess        func(context.Context, binding.Scope, string) (LiveAccess, error)
	ExchangeRefresh     func(context.Context, binding.Scope, string, CaptureRefresh) (RefreshedTokens, error)
	RevokeRefresh       func(context.Context, binding.Scope, string) error
	AuthorizeManagement func(context.Context, Deployment, Actor, ManagementRequest) (bool, error)
}

type Issue struct {
	ProviderSessionID  string
	ProviderVerifiedAt int64
	Flow               string
	Evidence           binding.Evidence
	Tokens             ProviderTokens
	AuthenticatedAt    int64
	WorkspaceID        string
	DeviceLabel        string
	EnterpriseEvidence *contract.EnterpriseEvidence
	Execution          *binding.ExecutionBinding
}

type Use struct {
	Handle      string
	WorkspaceID string
	Activity    bool
	Execution   *binding.ExecutionBinding
}

type Used struct {
	AuthenticatedAt    int64
	Family             binding.Family
	Live               LiveAccess
	EnterpriseEvidence *contract.EnterpriseEvidence
}

// Actor must come from the facade's current verified principal.
type Actor struct{ Principal string }

type ManagementRequest struct {
	Action string
	Target string
}
type ProviderCleanupStatus string

const (
	ProviderCleanupConfirmed ProviderCleanupStatus = "confirmed"
	ProviderCleanupPending   ProviderCleanupStatus = "pending"
	ProviderCleanupUnknown   ProviderCleanupStatus = "unknown"
)

type PageQuery struct {
	Limit  int
	Cursor string
}

type SessionInfo struct {
	SessionID   string `json:"sessionId"`
	ClientID    string `json:"clientId"`
	CreatedAt   int64  `json:"createdAt"`
	LastSeenAt  int64  `json:"lastSeenAt"`
	ExpiresAt   int64  `json:"expiresAt"`
	RevokedAt   int64  `json:"revokedAt,omitempty"`
	DeviceLabel string `json:"deviceLabel,omitempty"`
}

type Page struct {
	Sessions   []SessionInfo `json:"sessions"`
	NextCursor string        `json:"nextCursor,omitempty"`
}

type ReauthenticationRequired struct{}

func (ReauthenticationRequired) Error() string { return "unauthenticated" }
func (ReauthenticationRequired) Unwrap() error { return contract.ErrUnauthenticated }
