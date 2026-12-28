package auditflow

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"strings"
	"time"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
	"github.com/techsavvyash/heimdall/sdk/go/internal/identity"
)

func (a *Authentication) CheckPermission(ctx context.Context, principal *identity.Principal, tenant, permission, model string, version int, evaluate func(context.Context) (bool, error)) (bool, error) {
	return a.CheckLinkedPermission(ctx, principal, tenant, permission, model, version, "", func(ctx context.Context, _ string) (bool, error) { return evaluate(ctx) })
}

func (a *Authentication) CheckLinkedPermission(ctx context.Context, principal *identity.Principal, tenant, permission, model string, version int, parent string, evaluate func(context.Context, string) (bool, error)) (bool, error) {
	return a.checkTargetPermission(ctx, principal, tenant, permission, model, version, parent, nil, false, evaluate)
}

// CheckMembershipImport uses deployment policy in place of tenant user SSO.
func (a *Authentication) CheckMembershipImport(ctx context.Context, principal *identity.Principal, tenant, model string, version int, evaluate func(context.Context) (bool, error)) (bool, error) {
	return a.checkTargetPermission(ctx, principal, tenant, "membership.import", model, version, "", nil, true, func(ctx context.Context, _ string) (bool, error) { return evaluate(ctx) })
}

// CheckOwnerImport uses a separately authorized operator instead of tenant user SSO.
func (a *Authentication) CheckOwnerImport(ctx context.Context, principal *identity.Principal, tenant, model string, version int, evaluate func(context.Context) (bool, error)) (bool, error) {
	return a.checkTargetPermission(ctx, principal, tenant, "ownership.import_owner", model, version, "", nil, true, func(ctx context.Context, _ string) (bool, error) { return evaluate(ctx) })
}

func (a *Authentication) CheckResourcePermission(ctx context.Context, principal *identity.Principal, tenant, resourceType, resourceID, permission, model string, version int, parent string, evaluate func(context.Context) (bool, error)) (bool, error) {
	target := map[string]any{"type": resourceType, "id": resourceID}
	kind := strings.TrimPrefix(resourceType, "resource_")
	return a.checkTargetPermission(ctx, principal, tenant, permission, model, version, parent, target, false, func(ctx context.Context, _ string) (bool, error) { return evaluate(ctx) }, identity.BusinessTarget{Permission: strings.TrimPrefix(permission, kind+"."), ResourceType: kind, ResourceID: resourceID})
}

func (a *Authentication) checkTargetPermission(ctx context.Context, principal *identity.Principal, tenant, permission, model string, version int, parent string, target map[string]any, operatorImport bool, evaluate func(context.Context, string) (bool, error), business ...identity.BusinessTarget) (bool, error) {
	if !a.ownsDecision(principal) {
		return false, contract.ErrUnauthenticated
	}
	task := identity.ExecutionOf(principal)
	event := a.permissionRequest(principal, tenant, permission, model, version, parent, target)
	allowed, err := a.writer.run(ctx, event, func(ctx context.Context, decisionID string) (bool, error) {
		if !a.clientAllows(principal, tenant, permission, business) {
			return false, nil
		}
		if err := a.verifier.CheckScope(ctx, principal, tenant, false); err != nil {
			return false, err
		}
		if task == nil && !operatorImport {
			if allowed, err := a.permitsTenant(ctx, principal, tenant); err != nil || !allowed {
				return false, err
			}
		}
		if task != nil && business[0].Permission != "" {
			return task.Allows(ctx, business[0])
		}
		return evaluate(ctx, decisionID)
	})
	if err != nil || !allowed {
		return false, err
	}
	if err := a.verifier.CheckScope(ctx, principal, tenant, true); err != nil {
		if identity.IsOAuth(principal) {
			at := max(event["recordedAt"].(float64), float64(a.writer.now().UnixMilli()))
			return false, a.recordAuthentication(principal, event["requestId"].(string), at, err)
		}
		return false, err
	}
	return true, nil
}

// LoadCredential bounds a deployment-owned credential callback for managed provisioning.
func LoadCredential(ctx context.Context, load func(context.Context) (string, error)) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	value, err := bounded(ctx, load)
	if cancellation := contract.CheckCancellation(ctx); cancellation != nil {
		return "", cancellation
	}
	if err != nil {
		return "", contract.ErrUnavailable
	}
	return value, nil
}

func (a *Authentication) permissionRequest(principal *identity.Principal, tenant, permission, model string, version int, parent string, target map[string]any) map[string]any {
	at := float64(a.writer.now().UnixMilli())
	var request [16]byte
	rand.Read(request[:])
	task := identity.ExecutionOf(principal)
	event := map[string]any{
		"schemaVersion": float64(1), "eventId": "pending", "eventType": "heimdall.authorization.requested", "eventVersion": float64(1),
		"occurredAt": at, "recordedAt": at, "productId": a.writer.product, "environment": a.writer.environment, "tenantId": tenant,
		"actor":  a.auditActor(principal),
		"target": map[string]any{"type": "workspace", "id": tenant}, "action": permission, "permission": permission,
		"outcome": "requested", "requestId": hex.EncodeToString(request[:]), "source": "sdk", "sdkVersion": contract.SDKVersion,
		"attributes": map[string]any{}, "decisionId": "pending", "modelId": model, "manifestVersion": float64(version), "policyVersion": a.policy,
	}
	if parent != "" {
		event["parentDecisionId"] = parent
	}
	if tenant == "" {
		event["tenantId"] = nil
		if task != nil {
			event["tenantId"] = task.Context.WorkspaceID
		}
		event["target"] = map[string]any{"type": "product", "id": a.writer.product}
	}
	if target != nil {
		event["target"] = target
	}

	return event
}
