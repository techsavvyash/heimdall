package heimdall

import "github.com/techsavvyash/heimdall/sdk/go/internal/outbound"

type GuardScope = outbound.Scope
type GuardResource = outbound.Resource
type GuardEffect = outbound.Effect
type GuardEvidence = outbound.Evidence
type GuardActor = outbound.Actor
type GuardIdentity = outbound.Identity
type GuardRequest = outbound.Invocation
type Check = outbound.Check
type GuardedOperation[Input, Receipt any] = outbound.Call[*Principal, Input, Receipt]
type GuardResolution[Delivery any] = outbound.Resolution[Delivery]
type Operation[Input, Delivery, Receipt any] = outbound.Operation[Input, Delivery, Receipt]

// Guard registers one typed operation and a connector scoped to a tenant.
func Guard[Input, Delivery, Receipt any](
	tenant *Tenant, operation Operation[Input, Delivery, Receipt],
) GuardedOperation[Input, Receipt] {
	if tenant == nil || tenant.client == nil || tenant.client.outboundGuard == nil {
		return outbound.New(outbound.Scope{}, operation, outbound.Authorize[*Principal](nil))
	}
	scope, authorize := tenant.client.outboundGuard(tenant.id)
	if scope.WorkspaceID != tenant.id {
		return outbound.New(outbound.Scope{}, operation, outbound.Authorize[*Principal](nil))
	}
	return outbound.New(scope, operation, authorize)
}
