// Package resources coordinates managed resource relationships with the workspace gate.
package resources

import (
	"context"
	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
	"time"
)

type Scope struct {
	ProductID, Environment, StoreID, ModelID, ModelHash string
	ManifestVersion                                     int
	PolicyRevision                                      string
}

type ResourceRef struct {
	WorkspaceID string `json:"workspaceId"`
	Type        string `json:"type"`
	ID          string `json:"id"`
}

type Incarnation struct {
	ResourceRef
	Incarnation string `json:"incarnation"`
}

type Tuple = contract.GraphTuple

type Graph struct {
	Has   func(context.Context, Tuple) (bool, error)
	Check func(context.Context, Tuple) (bool, error)
	Write func(context.Context, []Tuple, []Tuple) error
}

type Relation struct{ Assignment, Kind, Manage string }
type Definition struct {
	GraphType       string
	CreatorRelation string
	Relations       map[string]Relation
}

type Kind string

const (
	Initialize Kind = "initialize"
	Grant      Kind = "grant"
	Revoke     Kind = "revoke"
	Retire     Kind = "retire"
)

type Mutation struct {
	Kind                                                 Kind
	Incarnation, Actor, IdempotencyKey, Relation, Target string
	ExpiresAt                                            *int64
}

type Command struct {
	Resource         Incarnation `json:"resource"`
	Kind             Kind        `json:"kind"`
	Actor            string      `json:"actor"`
	ActorGeneration  int64       `json:"actorGeneration"`
	Target           *string     `json:"target"`
	TargetGeneration *int64      `json:"targetGeneration"`
	Relation         *string     `json:"relation"`
	Manage           *string     `json:"manage"`
	CreatorRelation  *string     `json:"creatorRelation"`
	ExpiresAt        *int64      `json:"expiresAt"`
	EdgeSubject      *string     `json:"edgeSubject"`
	// Pin is the durable graph layout used by the incarnation record.
	Pin string `json:"pin"`
	// OperationPin binds replay and recovery to the exact model and policy.
	OperationPin string `json:"operationPin"`
}

type Receipt struct{ OperationID, Status string }

type MutationAudit struct {
	OperationID, Action, Stage, Status, Actor string
	Resource                                  Incarnation
}

type RecoveryContext struct {
	Scope                               Scope
	OperationID, GateRevision, Operator string
	Resource                            Incarnation
	Kind                                Kind
}

type Consult struct {
	Resource        Incarnation
	NowMillis       int64
	CreatorRelation string
	Relation        func(name, user string, generation int64, historical bool) (bool, error)
}

type gate struct {
	lifecycle, revision string
	blocked             bool
}

type incarnationRow struct {
	pin     string
	creator string
	retired bool
}

type assignmentRow struct {
	expiresAt *int64
}

type operation struct {
	operationID, requestDigest, gateRevision, state string
	command                                         Command
}

type Store interface {
	ready(context.Context) error
	gate(context.Context, Scope, string) (*gate, error)
	incarnation(context.Context, Scope, Incarnation) (*incarnationRow, error)
	businessID(context.Context, Scope, string, string, string) (string, error)
	assignment(context.Context, Scope, Incarnation, string, string) (*assignmentRow, error)
	find(context.Context, Scope, string, string) (*operation, error)
	reserve(context.Context, Scope, string, string, string, Command) (bool, *operation, error)
	confirm(context.Context, Scope, *operation, *string) error
	complete(context.Context, Scope, *operation) error
}

type Options struct {
	Store            Store
	Scope            Scope
	Graph            Graph
	Lookup           func(context.Context, ResourceRef) (string, error)
	Definition       func(string) (Definition, bool)
	Generation       func(context.Context, string, string) (int64, error)
	Member           func(context.Context, string, string) (bool, error)
	Authorize        func(context.Context, Command) (bool, error)
	Audit            func(context.Context, MutationAudit) error
	VerifyQuiescence func(context.Context, RecoveryContext, string) (bool, error)
	Now              func() time.Time
}
