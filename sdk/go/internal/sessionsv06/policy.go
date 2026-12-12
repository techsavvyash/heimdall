package sessionsv06

import (
	"context"
	"errors"
	"regexp"
	"time"

	"github.com/techsavvyash/heimdall/sdk/go/internal/binding"
	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

const maxSafe = 1<<53 - 1

var identifier = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,128}$`)

func millis(v int64) bool { return v > 0 && v <= maxSafe }

func duration(v int64) bool {
	return millis(v) && v <= maxSafe-time.Now().UnixMilli()-10000
}

func within(v int64, bound *LimitRange) bool {
	return bound != nil && duration(v) && v >= bound.MinMs && v <= bound.MaxMs
}

func validRange(v *LimitRange) bool {
	return v == nil || duration(v.MinMs) && duration(v.MaxMs) &&
		v.MinMs <= v.MaxMs && (v.DefaultMs == 0 || within(v.DefaultMs, v))
}

func copyPolicies(options Options) (map[string]ClientLimits, *WorkspacePolicy, error) {
	if len(options.Clients) == 0 && len(options.AgentClients) == 0 {
		return nil, nil, contract.ErrInvalidArgument
	}
	clients := make(map[string]ClientLimits, len(options.Clients))
	for id, limit := range options.Clients {
		if !contract.ValidClientID(id) || !duration(limit.AbsoluteMs) ||
			!duration(limit.IdleMs) || limit.IdleMs > limit.AbsoluteMs {
			return nil, nil, contract.ErrInvalidArgument
		}
		clients[id] = limit
	}
	policy := options.Workspace
	if policy == nil {
		return clients, nil, nil
	}
	if policy.Resolve == nil || !validRange(policy.AuthenticationAge) || !validRange(policy.Idle) {
		return nil, nil, contract.ErrInvalidArgument
	}
	copied := *policy
	if policy.AuthenticationAge != nil {
		value := *policy.AuthenticationAge
		copied.AuthenticationAge = &value
	}
	if policy.Idle != nil {
		value := *policy.Idle
		copied.Idle = &value
	}
	return clients, &copied, nil
}

func checkContext(ctx context.Context) error {
	if ctx == nil {
		return contract.ErrInvalidArgument
	}
	return contract.CheckCancellation(ctx)
}

// Callbacks receive a deadline and cannot leave the caller waiting after it.
// The buffered result lets a canceled callback return independently.
func dependency[T any](ctx context.Context, call func(context.Context) (T, error)) (T, error) {
	var empty T
	if err := checkContext(ctx); err != nil {
		return empty, err
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	type response struct {
		value T
		err   error
	}
	results := make(chan response, 1)
	go func() {
		if err := contract.CheckCancellation(ctx); err != nil {
			results <- response{err: err}
			return
		}
		value, err := call(ctx)
		results <- response{value: value, err: err}
	}()
	select {
	case <-ctx.Done():
		return empty, contract.CheckCancellation(ctx)
	case result := <-results:
		if err := contract.CheckCancellation(ctx); err != nil {
			return empty, err
		}
		if result.err == nil {
			return result.value, nil
		}
		var domain *contract.Error
		if errors.As(result.err, &domain) {
			return empty, contract.NewError(domain.Code, domain.OperationID)
		}
		return empty, contract.ErrUnavailable
	}
}

func resolveWorkspace(ctx context.Context, policy *WorkspacePolicy, scope binding.Scope, workspaceID string) (*WorkspaceRule, error) {
	if workspaceID == "" {
		return nil, nil
	}
	if !identifier.MatchString(workspaceID) {
		return nil, contract.ErrInvalidArgument
	}
	if policy == nil {
		return &WorkspaceRule{}, nil
	}
	rule, err := dependency(ctx, func(ctx context.Context) (*WorkspaceRule, error) {
		return policy.Resolve(ctx, scope, workspaceID)
	})
	if err != nil {
		return nil, err
	}
	result := WorkspaceRule{}
	if rule != nil {
		result = *rule
		if !millis(result.Revision) ||
			result.AuthenticationAgeMs != 0 && !within(result.AuthenticationAgeMs, policy.AuthenticationAge) ||
			result.IdleMs != 0 && !within(result.IdleMs, policy.Idle) {
			return nil, contract.ErrUnavailable
		}
	}
	if result.AuthenticationAgeMs == 0 && policy.AuthenticationAge != nil {
		result.AuthenticationAgeMs = policy.AuthenticationAge.DefaultMs
	}
	if result.IdleMs == 0 && policy.Idle != nil {
		result.IdleMs = policy.Idle.DefaultMs
	}
	return &result, nil
}
