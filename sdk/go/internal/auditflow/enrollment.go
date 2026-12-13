package auditflow

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"strings"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
	"github.com/techsavvyash/heimdall/sdk/go/internal/identity"
)

func CallPort[T any](ctx context.Context, port func(context.Context) (T, error)) (T, error) {
	value, err := bounded(ctx, port)
	if cancelled := contract.CheckCancellation(ctx); cancelled != nil {
		return value, cancelled
	}
	if err != nil {
		var domain *contract.Error
		if errors.As(err, &domain) {
			return value, contract.NewError(domain.Code, domain.OperationID)
		}
		return value, contract.ErrUnavailable
	}
	return value, nil
}

// Enrollment runs after provider verification, before a family can be issued.
func (a *Authentication) Enrollment(ctx context.Context, actor identity.Identity, tenant, rule, revision, model string, version int, outcome string) error {
	at := float64(a.writer.now().UnixMilli())
	var request [16]byte
	rand.Read(request[:])
	action := "enrollment." + strings.ReplaceAll(rule, "-", "_")
	event := map[string]any{
		"schemaVersion": float64(1), "eventId": "pending", "eventType": "heimdall.authorization.requested", "eventVersion": float64(1),
		"occurredAt": at, "recordedAt": at, "productId": a.writer.product, "environment": a.writer.environment, "tenantId": tenant,
		"actor":  map[string]any{"kind": "user", "issuer": actor.Issuer, "subject": actor.Subject},
		"target": map[string]any{"type": "workspace", "id": tenant}, "action": action, "permission": action,
		"outcome": "requested", "requestId": hex.EncodeToString(request[:]), "source": "sdk", "sdkVersion": contract.SDKVersion,
		"attributes": map[string]any{}, "decisionId": "pending", "modelId": model, "manifestVersion": float64(version), "policyVersion": revision,
	}
	if tenant == "" {
		event["tenantId"] = nil
		event["target"] = map[string]any{"type": "product", "id": a.writer.product}
	}
	_, err := a.writer.run(ctx, event, func(context.Context, string) (bool, error) {
		if outcome == "unavailable" {
			return false, contract.ErrUnavailable
		}
		return outcome == "eligible", nil
	})
	if outcome == "unavailable" && errors.Is(err, contract.ErrUnavailable) {
		return nil
	}
	return err
}
