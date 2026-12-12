package heimdall

import (
	"context"
	"time"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
	"github.com/techsavvyash/heimdall/sdk/go/internal/outbound"
)

type outboundAuthorizationPorts struct {
	audit     func(context.Context, *Principal, outbound.Request, func(context.Context, string) (bool, error)) (bool, error)
	workspace func(context.Context, *Principal, outbound.Request, string, string) (bool, error)
	resource  func(context.Context, *Principal, outbound.Request, outbound.Check, string) (outbound.CheckDecision, error)
	identity  func(context.Context, *Principal, outbound.Request) (outbound.Identity, time.Time, error)
	effect    func(context.Context, *Principal, outbound.Evidence, string) (bool, error)
	now       func() time.Time
}

func newOutboundAuthorization(ports outboundAuthorizationPorts) outbound.Authorize[*Principal] {
	return func(ctx context.Context, actor *Principal, request outbound.Request,
		evaluate func(context.Context, outbound.Authorization) (outbound.Evidence, error)) (bool, error) {
		if err := contract.CheckCancellation(ctx); err != nil {
			return false, err
		}
		return ports.audit(ctx, actor, request, func(ctx context.Context, parent string) (bool, error) {
			if !tenantID.MatchString(parent) {
				return false, ErrAuditUnavailable
			}
			if err := contract.CheckCancellation(ctx); err != nil {
				return false, err
			}
			allowed, err := ports.workspace(ctx, actor, request, request.Action, parent)
			if err != nil || !allowed {
				return false, err
			}
			if err := contract.CheckCancellation(ctx); err != nil {
				return false, err
			}
			identity, authenticatedAt, err := ports.identity(ctx, actor, request)
			if err != nil {
				return false, err
			}
			evidence, err := evaluate(ctx, outbound.Authorization{
				Identity: identity, AuthenticatedAt: authenticatedAt, Now: ports.now,
				Check: func(ctx context.Context, check outbound.Check) (outbound.CheckDecision, error) {
					if err := contract.CheckCancellation(ctx); err != nil {
						return outbound.CheckDecision{}, err
					}
					if check.Resource != nil {
						return ports.resource(ctx, actor, request, check, parent)
					}
					if check.Attributes != nil {
						return outbound.CheckDecision{}, ErrInvalidArgument
					}
					allowed, err := ports.workspace(ctx, actor, request, check.Permission, parent)
					return outbound.CheckDecision{Allowed: allowed}, err
				},
			})
			if err != nil {
				return false, err
			}
			if err := contract.CheckCancellation(ctx); err != nil {
				return false, err
			}
			// Recheck the named action after resolution, policy checks and approval.
			allowed, err = ports.workspace(ctx, actor, request, request.Action, parent)
			if err != nil || !allowed {
				return false, err
			}
			if err := contract.CheckCancellation(ctx); err != nil {
				return false, err
			}
			allowed, err = ports.effect(ctx, actor, evidence, parent)
			if err != nil {
				return false, err
			}
			if err := contract.CheckCancellation(ctx); err != nil {
				return false, err
			}
			return allowed, nil
		})
	}
}
