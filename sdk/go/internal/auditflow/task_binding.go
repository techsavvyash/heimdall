package auditflow

import (
	"crypto/rand"
	"encoding/hex"
	"errors"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

// BindTask starts an authorization record before durable placement. A pending
// request can name a verified proof digest, but cannot yet claim any authority.
func (a *Authentication) BindTask(workspace, proof, operation, model string, version int, actor map[string]any) (func(error) error, error) {
	ids := make([]byte, 64)
	if _, err := rand.Read(ids); err != nil {
		return nil, contract.ErrAuditUnavailable
	}
	d := a.writer
	at := float64(d.now().UnixMilli())
	event := map[string]any{
		"schemaVersion": float64(1), "eventVersion": float64(1), "productId": d.product, "environment": d.environment,
		"eventType": "heimdall.authorization.requested", "eventId": hex.EncodeToString(ids[:16]),
		"occurredAt": at, "recordedAt": at, "tenantId": workspace, "actor": actor,
		"target": map[string]any{"type": "execution", "id": proof}, "outcome": "requested",
		"action": "executions.bind", "permission": "executions.bind", "operationId": operation,
		"requestId": hex.EncodeToString(ids[16:32]), "decisionId": hex.EncodeToString(ids[32:48]),
		"source": "sdk", "sdkVersion": contract.SDKVersion, "policyVersion": a.policy, "modelId": model,
		"manifestVersion": float64(version), "attributes": map[string]any{}}
	if err := d.commit(event); err != nil {
		return nil, err
	}
	return func(failure error) error {
		now := max(at, float64(d.now().UnixMilli()))
		event["occurredAt"], event["recordedAt"] = now, now
		event["eventId"], event["eventType"] = hex.EncodeToString(ids[48:]), "heimdall.authorization.completed"
		if failure != nil {
			code := contract.Unavailable
			var typed *contract.Error
			if errors.As(failure, &typed) {
				code = typed.Code
			}
			outcome := "unavailable"
			switch code {
			case contract.Unauthenticated, contract.Forbidden:
				outcome = "deny"
			case contract.InvalidArgument:
				outcome = "invalid"
			case contract.OutcomeUnknown, contract.Cancelled:
				outcome = string(code)
			}
			event["outcome"], event["reasonCode"] = outcome, string(code)
		} else {
			event["outcome"] = "allow"
		}
		return d.commit(event)
	}, nil
}
