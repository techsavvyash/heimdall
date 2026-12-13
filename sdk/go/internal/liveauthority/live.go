// Package liveauthority binds execution checks to managed PostgreSQL and OpenFGA.
package liveauthority

import (
	"context"
	"database/sql"
	"errors"
	"regexp"
	"strings"
	"unicode/utf8"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
	"github.com/techsavvyash/heimdall/sdk/go/internal/delegation"
	"github.com/techsavvyash/heimdall/sdk/go/internal/execution"
	"github.com/techsavvyash/heimdall/sdk/go/internal/postgres"
)

// Model is the verified graph reader selected by the product and environment.
type Model interface {
	CheckMembership(ctx context.Context, user, workspace string) (bool, error)
	Check(ctx context.Context, user, workspace, permission string) (bool, error)
	CheckResource(ctx context.Context, user, workspace, resourceType, resourceID, permission string) (bool, error)
}

type Options struct {
	Scope           execution.Scope
	DB              *sql.DB
	Registry        *execution.Registry
	Model           Model
	Allows          func(context.Context, string) (bool, error)
	Active          func(context.Context, delegation.ActorRef, string) (bool, error)
	ResourceAccess  func(context.Context, string, string, string) (bool, error)
	ManagedResource func(context.Context, string, delegation.AuthorityCheck) (bool, error)
	Constrain       func(context.Context, delegation.Scope, delegation.AuthorityCheck) (bool, error)
}

type Authority struct {
	options        Options
	readGeneration func(context.Context, contract.WorkspaceScope, string) (int64, error)
}

var _ delegation.LiveAuthority = (*Authority)(nil)

var (
	scopeID      = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)
	workspaceID  = regexp.MustCompile(`^[A-Za-z0-9_-]{1,128}$`)
	agentSubject = regexp.MustCompile(`^heimdall_agent_[a-f0-9]{32}$`)
	permission   = regexp.MustCompile(`^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$`)
	resourceType = regexp.MustCompile(`^[a-z][a-z0-9_]{0,63}$`)
)

func New(options Options) (*Authority, error) {
	scope := options.Scope
	if !scopeID.MatchString(scope.ProductID) || !scopeID.MatchString(scope.Environment) ||
		!validText(scope.Issuer, 2048) || !validText(scope.Audience, 2048) ||
		options.DB == nil || options.Registry == nil || options.Model == nil || options.Allows == nil || options.Active == nil {
		return nil, contract.ErrInvalidArgument
	}
	return &Authority{options: options, readGeneration: func(ctx context.Context, scope contract.WorkspaceScope, user string) (int64, error) {
		return postgres.ReadMembershipGeneration(ctx, options.DB, scope, user)
	}}, nil
}

func validText(value string, max int) bool {
	return value != "" && len(value) <= max && utf8.ValidString(value) && !strings.ContainsRune(value, 0)
}

func (a *Authority) scoped(ctx context.Context, scope delegation.Scope) (bool, error) {
	if ctx == nil {
		return false, contract.ErrInvalidArgument
	}
	if err := contract.CheckCancellation(ctx); err != nil {
		return false, err
	}
	if !scopeID.MatchString(scope.ProductID) || !scopeID.MatchString(scope.Environment) || !workspaceID.MatchString(scope.WorkspaceID) {
		return false, contract.ErrInvalidArgument
	}
	return scope.ProductID == a.options.Scope.ProductID && scope.Environment == a.options.Scope.Environment, nil
}

func (a *Authority) principal(actor delegation.ActorRef) (string, error) {
	if (actor.Kind != "human" && actor.Kind != "agent") || !validText(actor.Issuer, 2048) || !validText(actor.Subject, 1024) {
		return "", contract.ErrInvalidArgument
	}
	if actor.Issuer != a.options.Scope.Issuer ||
		(actor.Kind == "agent" && !agentSubject.MatchString(actor.Subject)) ||
		(actor.Kind == "human" && strings.HasPrefix(actor.Subject, "heimdall_agent_")) {
		return "", nil
	}
	return contract.EncodeIdentity(actor.Issuer, actor.Subject)
}

func liveRead[T any](ctx context.Context, read func() (T, error)) (T, error) {
	var zero T
	if err := contract.CheckCancellation(ctx); err != nil {
		return zero, err
	}
	value, dependency := read()
	if err := contract.CheckCancellation(ctx); err != nil {
		return zero, err
	}
	if dependency == nil {
		return value, nil
	}
	if errors.Is(dependency, context.Canceled) {
		return zero, contract.ErrCancelled
	}
	if errors.Is(dependency, context.DeadlineExceeded) {
		return zero, contract.ErrDeadlineExceeded
	}
	var known *contract.Error
	if errors.As(dependency, &known) && known != nil {
		return zero, contract.NewError(known.Code, known.OperationID)
	}
	return zero, contract.ErrUnavailable
}

func (a *Authority) Eligibility(ctx context.Context, scope delegation.Scope, actor delegation.ActorRef) (int64, error) {
	if ok, err := a.scoped(ctx, scope); err != nil || !ok {
		return 0, err
	}
	user, err := a.principal(actor)
	if err != nil || user == "" {
		return 0, err
	}
	workspace := scope.WorkspaceID
	binding := contract.WorkspaceScope{ProductID: scope.ProductID, Environment: scope.Environment, WorkspaceID: workspace}
	read := func() (int64, error) { return a.readGeneration(ctx, binding, user) }
	generation, err := liveRead(ctx, read)
	if err != nil || generation == 0 {
		return 0, err
	}
	if generation < 0 || generation > 9007199254740991 {
		return 0, contract.ErrUnavailable
	}
	if allowed, err := liveRead(ctx, func() (bool, error) { return a.options.Allows(ctx, workspace) }); err != nil || !allowed {
		return 0, err
	}
	if active, err := liveRead(ctx, func() (bool, error) { return a.options.Active(ctx, actor, workspace) }); err != nil || !active {
		return 0, err
	}
	if member, err := liveRead(ctx, func() (bool, error) { return a.options.Model.CheckMembership(ctx, user, workspace) }); err != nil || !member {
		return 0, err
	}
	after, err := liveRead(ctx, read)
	if after < 0 || after > 9007199254740991 {
		return 0, contract.ErrUnavailable
	}
	if err != nil || generation != after {
		return 0, err
	}
	return generation, nil
}

func (a *Authority) Check(ctx context.Context, scope delegation.Scope, check delegation.AuthorityCheck) (bool, error) {
	if ok, err := a.scoped(ctx, scope); err != nil || !ok {
		return false, err
	}
	if check.Audience != a.options.Scope.Audience {
		return false, nil
	}
	actors := []delegation.ActorRef{check.Actor, check.Subject, check.Authority}
	if check.Recipient != nil {
		recipient := *check.Recipient
		check.Recipient = &recipient
		actors = append(actors, recipient)
	}
	if check.Initiator != nil {
		initiator := *check.Initiator
		if check.Purpose != "exercise" || check.Actor != check.Subject || initiator.Subject == check.Actor.Subject {
			return false, nil
		}
		check.Initiator = &initiator
		actors = append(actors, initiator)
	}
	principals := make([]string, len(actors))
	for i, actor := range actors {
		user, err := a.principal(actor)
		if err != nil || user == "" {
			return false, err
		}
		principals[i] = user
	}
	target := check.Target
	resource := target.ResourceType != "" || target.ResourceID != ""
	if len(target.Permission) > 128 || !permission.MatchString(target.Permission) ||
		(resource && (!resourceType.MatchString(target.ResourceType) || !workspaceID.MatchString(target.ResourceID))) {
		return false, contract.ErrInvalidArgument
	}
	mode := ""
	if check.Purpose == "independent" {
		mode = string(delegation.Independent)
	} else if check.Initiator != nil {
		mode = string(delegation.Instructed)
	} else if check.Purpose == "exercise" && check.Actor != check.Subject {
		mode = string(delegation.Delegated)
	}
	if !a.options.Registry.Accepts(check.ClientID, check.Actor.Kind, mode) {
		return false, nil
	}
	rule, ok := a.options.Registry.Rule(check.ClientID, target.Permission, target.ResourceType)
	if !ok {
		return false, nil
	}
	workspace := scope.WorkspaceID
	if allowed, err := liveRead(ctx, func() (bool, error) { return a.options.Allows(ctx, workspace) }); err != nil || !allowed {
		return false, err
	}
	if resource && a.options.ManagedResource == nil {
		if a.options.ResourceAccess == nil {
			return false, nil
		}
		active, err := liveRead(ctx, func() (bool, error) {
			return a.options.ResourceAccess(ctx, workspace, target.ResourceType, target.ResourceID)
		})
		if err != nil || !active {
			return false, err
		}
	}
	allowed, err := a.checkGraph(ctx, workspace, check, rule, principals, resource)
	if err != nil || !allowed {
		return allowed, err
	}
	if resource && a.options.ManagedResource != nil {
		// The policy adapter cannot mutate the context subsequently used by constraints.
		selected := check
		if check.Recipient != nil {
			recipient := *check.Recipient
			selected.Recipient = &recipient
		}
		if check.Initiator != nil {
			initiator := *check.Initiator
			selected.Initiator = &initiator
		}
		allowed, err := liveRead(ctx, func() (bool, error) { return a.options.ManagedResource(ctx, workspace, selected) })
		if err != nil || !allowed {
			return allowed, err
		}
	}
	if a.options.Constrain == nil {
		return true, nil
	}
	return liveRead(ctx, func() (bool, error) { return a.options.Constrain(ctx, scope, check) })
}

func (a *Authority) checkGraph(ctx context.Context, workspace string, check delegation.AuthorityCheck, rule execution.ClientRule, principals []string, resource bool) (bool, error) {
	subject := principals[1]
	target := check.Target
	model := a.options.Model
	workspacePermission := func(user, permission string) (bool, error) {
		return liveRead(ctx, func() (bool, error) { return model.Check(ctx, user, workspace, permission) })
	}
	switch check.Purpose {
	case "independent":
		return check.Recipient == nil && check.Actor == check.Subject && check.Subject == check.Authority, nil
	case "exercise":
		if check.Recipient != nil || check.Subject != check.Authority {
			return false, nil
		}
		if resource {
			if a.options.ManagedResource != nil {
				return true, nil
			}
			return liveRead(ctx, func() (bool, error) {
				return model.CheckResource(ctx, subject, workspace, target.ResourceType, target.ResourceID, target.Permission)
			})
		}
		return workspacePermission(subject, target.Permission)
	case "delegate", "request":
		if check.Recipient == nil || check.Actor != check.Subject {
			return false, nil
		}
		right := rule.DelegateWith
		if check.Purpose == "request" {
			if check.Authority != *check.Recipient {
				return false, nil
			}
			right = rule.RequestWith
		}
		if right == "" {
			return false, nil
		}
		allowed, err := workspacePermission(subject, right)
		if err != nil || !allowed || rule.RecipientWith == "" {
			return allowed, err
		}
		return workspacePermission(principals[3], rule.RecipientWith)
	default:
		return false, nil
	}
}
