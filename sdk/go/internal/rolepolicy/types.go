package rolepolicy

import (
	"context"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

type Scope = contract.WorkspaceScope

type Binding struct {
	StoreID         string `json:"storeId"`
	ModelID         string `json:"modelId"`
	ModelHash       string `json:"modelHash"`
	ManifestVersion int    `json:"manifestVersion"`
}

type Tuple struct {
	User     string `json:"user"`
	Relation string `json:"relation"`
	Object   string `json:"object"`
}

type Change struct {
	Tuple   Tuple `json:"tuple"`
	Present bool  `json:"present"`
	Before  bool  `json:"before"`
}

type Request struct {
	ExpectedRevision int64
	IdempotencyKey   string
}
type Adjustment struct {
	Request
	Role, Permission string
	Enabled          bool
}
type CustomRole struct {
	Request
	Name        string
	Permissions []string
}
type RoleUpdate struct {
	Request
	RoleID      string
	Name        *string
	Permissions []string
}
type Retirement struct {
	Request
	RoleID string
}
type Assignment struct {
	Retirement
	Target string
}
type Migration struct {
	Request
	Proof string
}
type Initialization struct {
	IdempotencyKey string
}

type Role struct {
	ID          string   `json:"id"`
	Name        string   `json:"name"`
	Permissions []string `json:"permissions"`
}
type roleRecord struct {
	Role
	Assignments map[string]int64 `json:"assignments"`
}
type State struct {
	Revision int64                      `json:"revision"`
	Switches map[string]map[string]bool `json:"switches"`
	Defaults map[string]map[string]bool `json:"defaults"`
	Mapping  contract.RolePolicyMapping `json:"mapping"`
	Roles    []roleRecord               `json:"roles"`
}

type Snapshot struct {
	WorkspaceRevision string
	Blocked           bool
	Binding           *Binding
	State             *State
}

type Receipt struct {
	OperationID string `json:"operationId"`
	Status      string `json:"status"`
	Revision    int64  `json:"revision"`
	RoleID      string `json:"roleId,omitempty"`
}
type Operation struct {
	ID              string   `json:"id"`
	Digest          string   `json:"digest"`
	Binding         Binding  `json:"binding"`
	PreviousBinding *Binding `json:"previousBinding,omitempty"`
	Action          Action   `json:"action"`
	ActorHash       string   `json:"actorHash"`
	BaseRevision    int64    `json:"baseRevision"`
	Next            State    `json:"next"`
	Changes         []Change `json:"changes"`
	RoleID          string   `json:"roleId,omitempty"`
}

type JournalEntry struct {
	Operation Operation
	Receipt   *Receipt
}

type Action string

const (
	Read       Action = "read"
	Initialize Action = "initialize"
	Set        Action = "set"
	Create     Action = "create"
	Update     Action = "update"
	Retire     Action = "retire"
	Assign     Action = "assign"
	Unassign   Action = "unassign"
	Recover    Action = "recover"
	Preview    Action = "preview"
	Migrate    Action = "migrate"
)

type Authorization struct {
	Action              Action
	Actor, Role, Target string
	Permissions         []string
}
type Audit struct {
	Authorization
	Phase, OperationID string
	Recovery           bool
}
type Store interface {
	Load(context.Context, Scope) (Snapshot, error)
	Ready(context.Context, Scope, Binding) error
	Find(context.Context, Scope, string) (*JournalEntry, error)
	Begin(context.Context, Scope, string, Operation) error
	Finish(context.Context, Scope, Operation, string) (Receipt, error)
}

type Ports struct {
	Store            Store
	Authorize        func(context.Context, Scope, Authorization) (bool, error)
	Generation       func(context.Context, Scope, string) (int64, error)
	HasRole          func(context.Context, Scope, string, string) (bool, error)
	CanGrant         func(context.Context, Scope, string, string) (bool, error)
	Apply            func(context.Context, Scope, Binding, []Change) error
	Matches          func(context.Context, Scope, Binding, []Change) (bool, error)
	Audit            func(context.Context, Scope, Audit) error
	VerifyQuiescence func(context.Context, Scope, Binding, string, string) (bool, error)
}

type Switch struct {
	Default    bool `json:"default"`
	Enabled    bool `json:"enabled"`
	Overridden bool `json:"overridden"`
}
type ReadResult struct {
	Revision                 int64                        `json:"revision"`
	Switches                 map[string]map[string]Switch `json:"switches"`
	Roles                    []Role                       `json:"roles"`
	AllowedCustomPermissions []string                     `json:"allowedCustomPermissions"`
	CustomAssignmentRoles    []string                     `json:"customAssignmentRoles"`
}

type AffectedRole struct {
	RoleID             string   `json:"roleId"`
	Assignments        int      `json:"assignments"`
	RemovedPermissions []string `json:"removedPermissions"`
}
type AffectedAdjustment struct {
	Role       string `json:"role"`
	Permission string `json:"permission"`
}
type ChangedDefault struct {
	AffectedAdjustment
	Enabled bool `json:"enabled"`
}
type MigrationPreview struct {
	Previous           Binding              `json:"previous"`
	Candidate          Binding              `json:"candidate"`
	Revision           int64                `json:"revision"`
	AffectedRoles      []AffectedRole       `json:"affectedRoles"`
	RemovedAdjustments []AffectedAdjustment `json:"removedAdjustments"`
	ChangedDefaults    []ChangedDefault     `json:"changedDefaults"`
}

type Definition struct {
	Binding Binding
	Mapping contract.RolePolicyMapping
}
