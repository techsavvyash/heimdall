// Package outbound coordinates a single audited authorization and connector invocation.
package outbound

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"sync/atomic"
	"time"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

type Scope struct {
	ProductID   string `json:"productId"`
	Environment string `json:"environment"`
	WorkspaceID string `json:"workspaceId"`
}

type Resource struct {
	Type        string `json:"type"`
	ID          string `json:"id"`
	Incarnation string `json:"incarnation"`
}

type Effect struct {
	ConnectionID         string   `json:"connectionId"`
	ConnectionGeneration int64    `json:"connectionGeneration"`
	AccountID            string   `json:"accountId"`
	DestinationID        string   `json:"destinationId"`
	ContentDigest        string   `json:"contentDigest"`
	Resource             Resource `json:"resource"`
	FactsDigest          string   `json:"factsDigest,omitempty"`
}

type Check struct {
	Permission string
	Resource   *Resource
	Attributes map[string]any
}

type Resolution[Delivery any] struct {
	Effect Effect
	// Delivery is JSON-compatible product data. External credentials belong in the connector.
	Delivery Delivery
}

type Actor struct {
	Kind    string `json:"kind"`
	Issuer  string `json:"issuer"`
	Subject string `json:"subject"`
}

type Identity struct {
	Actor       Actor  `json:"actor"`
	Authority   Actor  `json:"authority"`
	Mode        string `json:"mode"`
	ExecutionID string `json:"executionId,omitempty"`
	Initiator   *Actor `json:"initiator,omitempty"`
}

type Request struct {
	Scope       Scope
	Action      string
	OperationID string
}

type Evidence struct {
	Request
	Effect         Effect
	EffectDigest   string
	DecisionDigest string
	Identity       Identity
}

type Operation[Input, Delivery, Result any] struct {
	Action           string
	Resolve          func(context.Context, Input, Scope) (Resolution[Delivery], error)
	RequireAll       func(Resolution[Delivery]) []Check
	Execute          func(context.Context, Resolution[Delivery], Evidence) (Result, error)
	RecentAuthMaxAge time.Duration
	Approval         func(context.Context, Evidence) (bool, error)
	TaskBinding      func(context.Context, Evidence) (bool, error)
}

type Invocation struct {
	OperationKey string
}

type CheckDecision struct {
	Allowed       bool
	BindingDigest string
}

type Authorization struct {
	Now             func() time.Time
	AuthenticatedAt time.Time
	Identity        Identity
	Check           func(context.Context, Check) (CheckDecision, error)
}

type Authorize[A any] func(context.Context, A, Request, func(context.Context, Authorization) (Evidence, error)) (bool, error)

type Call[A, Input, Result any] func(context.Context, A, Input, ...Invocation) (Result, error)

type prepared struct {
	evidence Evidence
	delivery []byte
}

func recent(authorization Authorization, maxAge time.Duration) error {
	maxMillis := maxAge.Milliseconds()
	now := authorization.Now().UnixMilli()
	observed := authorization.AuthenticatedAt.UnixMilli()
	if now < 0 || now > maxSafeInteger {
		return contract.ErrUnavailable
	}
	if observed <= 0 || observed > now || now-observed > maxMillis {
		return contract.ErrUnauthenticated
	}
	return nil
}

func dependency(ctx context.Context, err error) error {
	if cancelled := contract.CheckCancellation(ctx); cancelled != nil {
		return cancelled
	}
	if err == nil {
		return nil
	}
	var domain *contract.Error
	switch {
	case errors.Is(err, context.Canceled):
		return contract.ErrCancelled
	case errors.Is(err, context.DeadlineExceeded):
		return contract.ErrDeadlineExceeded
	case errors.As(err, &domain) && domain != nil:
		return contract.NewError(domain.Code, domain.OperationID)
	default:
		return contract.ErrUnavailable
	}
}

func prepare[Input, Delivery, Result any](
	ctx context.Context, request Request, identity Identity, authorization Authorization,
	operation Operation[Input, Delivery, Result], input Input, expectedEffect string,
) (prepared, error) {
	if err := contract.CheckCancellation(ctx); err != nil {
		return prepared{}, err
	}
	if operation.RecentAuthMaxAge != 0 {
		if err := recent(authorization, operation.RecentAuthMaxAge); err != nil {
			return prepared{}, err
		}
	}
	resolved, err := operation.Resolve(ctx, input, request.Scope)
	if err = dependency(ctx, err); err != nil {
		return prepared{}, err
	}
	effect, err := effectOf(resolved.Effect)
	if err != nil {
		return prepared{}, err
	}
	body, delivery, err := snapshot(resolved.Delivery)
	if err != nil {
		return prepared{}, err
	}
	// Give the policy builder a detached view. Only the bound snapshot may reach dispatch.
	var detached Delivery
	if err = json.Unmarshal(body, &detached); err != nil {
		return prepared{}, contract.ErrInvalidArgument
	}
	required, err := checksOf(operation.RequireAll(Resolution[Delivery]{Effect: resolved.Effect, Delivery: detached}))
	if err != nil {
		return prepared{}, err
	}
	checks := make([]any, len(required))
	for i, check := range required {
		checks[i] = check.binding
	}
	effectDigest, err := contract.AuditDigest(map[string]any{
		"domain": "heimdall.outbound.effect.v1", "scope": scopeObject(request.Scope), "action": request.Action,
		"effect": effect, "delivery": delivery, "checks": checks,
	})
	if err != nil {
		return prepared{}, err
	}
	if expectedEffect != "" && effectDigest != expectedEffect {
		return prepared{}, contract.ErrForbidden
	}
	checked := make([]any, len(required))
	for i, check := range required {
		if err := contract.CheckCancellation(ctx); err != nil {
			return prepared{}, err
		}
		result, err := authorization.Check(ctx, check.check)
		if err = dependency(ctx, err); err != nil {
			return prepared{}, err
		}
		if result.BindingDigest != "" && !digestPattern.MatchString(result.BindingDigest) {
			return prepared{}, contract.ErrUnavailable
		}
		if !result.Allowed {
			return prepared{}, contract.ErrForbidden
		}
		var binding any
		if result.BindingDigest != "" {
			binding = result.BindingDigest
		}
		checked[i] = []any{check.binding, binding}
	}
	decisionDigest, err := contract.AuditDigest(map[string]any{"effectDigest": effectDigest, "checked": checked})
	if err != nil {
		return prepared{}, err
	}
	return prepared{
		evidence: Evidence{Request: request, Effect: resolved.Effect, EffectDigest: effectDigest,
			DecisionDigest: decisionDigest, Identity: identity},
		delivery: body,
	}, nil
}

func prove(ctx context.Context, evidence Evidence, verify func(context.Context, Evidence) (bool, error)) error {
	if verify == nil {
		return nil
	}
	if err := contract.CheckCancellation(ctx); err != nil {
		return err
	}
	evidence.Identity = cloneIdentity(evidence.Identity)
	valid, err := verify(ctx, evidence)
	if err = dependency(ctx, err); err != nil {
		return err
	}
	if !valid {
		return contract.ErrForbidden
	}
	return nil
}

func operationID(scope Scope, action string, args []Invocation) (string, error) {
	var key string
	switch len(args) {
	case 0:
	case 1:
		key = args[0].OperationKey
	default:
		return "", contract.ErrInvalidArgument
	}
	if key == "" {
		var bytes [16]byte
		if _, err := rand.Read(bytes[:]); err != nil {
			return "", contract.ErrUnavailable
		}
		key = hex.EncodeToString(bytes[:])
	}
	if !tokenPattern.MatchString(key) {
		return "", contract.ErrInvalidArgument
	}
	return contract.AuditDigest(map[string]any{
		"domain": "heimdall.outbound.operation.v1", "scope": scopeObject(scope), "action": action, "key": key,
	})
}

func New[A, Input, Delivery, Result any](
	scope Scope, operation Operation[Input, Delivery, Result], authorize Authorize[A],
) Call[A, Input, Result] {
	valid := validScope(scope) && validPermission(operation.Action) &&
		operation.Resolve != nil && operation.RequireAll != nil && operation.Execute != nil && authorize != nil &&
		operation.RecentAuthMaxAge >= 0 && operation.RecentAuthMaxAge%time.Millisecond == 0
	return func(ctx context.Context, actor A, input Input, options ...Invocation) (Result, error) {
		var zero Result
		if ctx == nil || !valid {
			return zero, contract.ErrInvalidArgument
		}
		if err := contract.CheckCancellation(ctx); err != nil {
			return zero, err
		}
		id, err := operationID(scope, operation.Action, options)
		if err != nil {
			return zero, err
		}
		request := Request{Scope: scope, Action: operation.Action, OperationID: id}
		completed := make(chan prepared, 1)
		var started atomic.Bool
		allowed, err := authorize(ctx, actor, request, func(c context.Context, auth Authorization) (Evidence, error) {
			if !started.CompareAndSwap(false, true) {
				return Evidence{}, contract.ErrInvalidArgument
			}
			identity, err := identityOf(auth.Identity)
			if err != nil {
				return Evidence{}, err
			}
			if auth.Now == nil || auth.Check == nil {
				return Evidence{}, contract.ErrUnavailable
			}
			var task func(context.Context, Evidence) (bool, error)
			if identity.ExecutionID != "" {
				task = operation.TaskBinding
				if task == nil {
					return Evidence{}, contract.ErrForbidden
				}
			}
			first, err := prepare(c, request, identity, auth, operation, input, "")
			if err != nil {
				return Evidence{}, err
			}
			if err := prove(c, first.evidence, task); err != nil {
				return Evidence{}, err
			}
			if err := prove(c, first.evidence, operation.Approval); err != nil {
				return Evidence{}, err
			}
			latest, err := prepare(c, request, identity, auth, operation, input, first.evidence.EffectDigest)
			if err != nil {
				return Evidence{}, err
			}
			if latest.evidence.DecisionDigest != first.evidence.DecisionDigest {
				return Evidence{}, contract.ErrForbidden
			}
			if err := prove(c, latest.evidence, task); err != nil {
				return Evidence{}, err
			}
			if err := prove(c, latest.evidence, operation.Approval); err != nil {
				return Evidence{}, err
			}
			completed <- latest
			evidence := latest.evidence
			evidence.Identity = cloneIdentity(evidence.Identity)
			return evidence, nil
		})
		if err != nil {
			return zero, err
		}
		if err := contract.CheckCancellation(ctx); err != nil {
			return zero, err
		}
		if !allowed {
			return zero, contract.ErrForbidden
		}
		var latest prepared
		select {
		case latest = <-completed:
		default:
			return zero, contract.ErrForbidden
		}
		var delivery Delivery
		if err := json.Unmarshal(latest.delivery, &delivery); err != nil {
			return zero, contract.ErrUnavailable
		}
		if err := contract.CheckCancellation(ctx); err != nil {
			return zero, err
		}
		result, err := operation.Execute(ctx, Resolution[Delivery]{Effect: latest.evidence.Effect, Delivery: delivery}, latest.evidence)
		if err != nil && (errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) ||
			errors.Is(err, contract.ErrCancelled) || errors.Is(err, contract.ErrDeadlineExceeded) || errors.Is(err, contract.ErrOutcomeUnknown)) {
			return zero, contract.NewError(contract.OutcomeUnknown, id)
		}
		return result, err
	}
}
