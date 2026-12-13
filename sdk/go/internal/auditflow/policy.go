package auditflow

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
	"github.com/techsavvyash/heimdall/sdk/go/internal/identity"
)

// CommitPolicy records the exact mutation stage without persisting caller
// attributes, product payloads, or recovery proof material.
func (a *Authentication) CommitPolicy(actor *identity.Principal, workspace, action, phase, operationID, model string, version int, policyVersion string, details ...any) error {
	if !a.Owns(actor) {
		return contract.ErrUnauthenticated
	}
	var eventID, requestID [16]byte
	rand.Read(eventID[:])
	rand.Read(requestID[:])
	data, err := json.Marshal(append([]any{a.writer.product, a.writer.environment, workspace, action}, details...))
	if err != nil {
		return contract.ErrAuditUnavailable
	}
	digest := sha256.Sum256(data)
	now := float64(a.writer.now().UnixMilli())
	outcome := "succeeded"
	if phase == "denied" || phase == "failed" {
		outcome = "failed"
	}
	event := map[string]any{
		"schemaVersion": float64(1), "eventId": hex.EncodeToString(eventID[:]), "eventType": "heimdall.policy.completed", "eventVersion": float64(1),
		"occurredAt": now, "recordedAt": now, "productId": a.writer.product, "environment": a.writer.environment, "tenantId": workspace, "actor": a.auditActor(actor),
		"target": map[string]any{"type": "managed_policy", "id": hex.EncodeToString(digest[:])}, "action": action + "." + phase, "outcome": outcome,
		"requestId": hex.EncodeToString(requestID[:]), "source": "sdk", "sdkVersion": contract.SDKVersion, "attributes": map[string]any{},
		"modelId": model, "manifestVersion": float64(version), "policyVersion": policyVersion,
	}
	if operationID != "" {
		event["operationId"] = operationID
	}
	return a.writer.commit(event)
}
