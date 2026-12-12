package contract

import (
	"encoding/json"
	"reflect"
)

const MaxAuditSnapshotChildren = 256

// ValidateAuditSnapshotBatch verifies decoded audit events of one phase of one
// workspace snapshot, before an audit port is invoked or opens a transaction.
func ValidateAuditSnapshotBatch(events []map[string]any) error {
	if len(events) == 0 || len(events) > MaxAuditSnapshotChildren {
		return ErrInvalidArgument
	}
	first := events[0]
	if first["eventType"] != "heimdall.authorization.requested" && first["eventType"] != "heimdall.authorization.completed" {
		return ErrInvalidArgument
	}
	eventIDs := make(map[string]bool, len(events))
	decisionIDs := make(map[string]bool, len(events))
	for _, event := range events {
		if err := ValidateAuditShape(event); err != nil {
			return err
		}
		raw, err := json.Marshal(event)
		var typed AuditEvent
		if err != nil || json.Unmarshal(raw, &typed) != nil ||
			ValidateAuditEvent(typed, "sdk", nil) != nil {
			return ErrInvalidArgument
		}
		if typed.Source != "sdk" || typed.ParentDecisionID == "" || typed.OperationID != "" ||
			typed.TenantID == nil || typed.Target.Type != "workspace" || typed.Target.ID != *typed.TenantID ||
			typed.Action != typed.Permission || typed.Outcome == "outcome_unknown" ||
			(typed.Actor.Kind != "user" && typed.Actor.Kind != "agent") {
			return ErrInvalidArgument
		}
		for _, field := range []string{"eventType", "productId", "environment", "tenantId", "parentDecisionId", "requestId", "actor", "modelId", "manifestVersion", "policyVersion", "attributes"} {
			if !reflect.DeepEqual(first[field], event[field]) {
				return ErrInvalidArgument
			}
		}
		eventID := event["eventId"].(string)
		if eventIDs[eventID] || decisionIDs[typed.DecisionID] || typed.DecisionID == typed.ParentDecisionID {
			return ErrInvalidArgument
		}
		eventIDs[eventID] = true
		decisionIDs[typed.DecisionID] = true
	}
	return nil
}
