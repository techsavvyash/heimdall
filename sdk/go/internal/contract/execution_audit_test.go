package contract

import (
	"encoding/json"
	"errors"
	"maps"
	"os"
	"testing"
)

func TestExecutionAudit(t *testing.T) {
	raw, err := os.ReadFile("../../../../contracts/fixtures/execution-audit.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixture struct {
		Event map[string]any
		Cases []map[string]any
	}
	if err := json.Unmarshal(raw, &fixture); err != nil || len(fixture.Cases) == 0 {
		t.Fatal("invalid shared fixture", err)
	}
	schema := payloadSchema(t, "audit-event")
	for _, c := range fixture.Cases {
		t.Run(c["name"].(string), func(t *testing.T) {
			event := maps.Clone(fixture.Event)
			for _, k := range []string{"actor", "action", "tenantId", "outcome"} {
				if v, ok := c[k]; ok {
					event[k] = v
				}
			}
			shape := c["shape"].(bool)
			if (schema.Validate(event) == nil) != shape || (ValidateAuditShape(event) == nil) != shape {
				t.Fatal("schema or structural validator mismatch", schema.Validate(event))
			}
			if !shape {
				return
			}
			origin, _ := c["origin"].(string)
			if origin == "" {
				origin = "sdk"
			}
			encoded, err := json.Marshal(event)
			if err != nil {
				t.Fatal(err)
			}
			var typed AuditEvent
			if err := json.Unmarshal(encoded, &typed); err != nil {
				t.Fatal(err)
			}
			err = ValidateAuditEvent(typed, origin, func(string, int, map[string]any) bool { return true })
			if (err == nil) != c["valid"].(bool) {
				t.Fatal("semantic mismatch", err)
			}
		})
	}
}

func TestAssignmentAudit(t *testing.T) {
	raw, err := os.ReadFile("../../../../contracts/fixtures/assignment-audit.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixture struct {
		Event, Human, Agent map[string]any
		Cases               []struct {
			Name, Actor, Origin            string
			Shape, Valid                   bool
			Event, ActorFields, Assignment map[string]any
			OmitAssignment, OmitEvent      []string
		}
	}
	if err := json.Unmarshal(raw, &fixture); err != nil || len(fixture.Cases) == 0 {
		t.Fatal("invalid assignment audit fixture", err)
	}
	schema := payloadSchema(t, "audit-event")
	for _, c := range fixture.Cases {
		t.Run(c.Name, func(t *testing.T) {
			actor := maps.Clone(fixture.Agent)
			if c.Actor == "human" {
				actor = maps.Clone(fixture.Human)
			}
			maps.Copy(actor, c.ActorFields)
			assignment := maps.Clone(actor["assignment"].(map[string]any))
			maps.Copy(assignment, c.Assignment)
			for _, key := range c.OmitAssignment {
				delete(assignment, key)
			}
			actor["assignment"] = assignment
			event := maps.Clone(fixture.Event)
			maps.Copy(event, c.Event)
			for _, key := range c.OmitEvent {
				delete(event, key)
			}
			event["actor"] = actor
			if (schema.Validate(event) == nil) != c.Shape || (ValidateAuditShape(event) == nil) != c.Shape {
				t.Fatal("schema or structural validator mismatch", schema.Validate(event))
			}
			if !c.Shape {
				return
			}
			encoded, err := json.Marshal(event)
			if err != nil {
				t.Fatal(err)
			}
			var typed AuditEvent
			if err := json.Unmarshal(encoded, &typed); err != nil {
				t.Fatal(err)
			}
			origin := c.Origin
			if origin == "" {
				origin = "sdk"
			}
			err = ValidateAuditEvent(typed, origin, func(string, int, map[string]any) bool { return true })
			if (err == nil) != c.Valid {
				t.Fatal("semantic mismatch", err)
			}
		})
	}
	t.Run("preserves immutable assignment in retained history", func(t *testing.T) {
		terminal := maps.Clone(fixture.Event)
		terminal["actor"] = fixture.Agent
		request := maps.Clone(terminal)
		request["eventType"], request["eventId"], request["outcome"] =
			"heimdall.authorization.requested", "request-event", "requested"
		tenant := "north"
		scope := RetentionScope{ProductID: "ledger", Environment: "production", TenantID: &tenant}
		source := func(event map[string]any) RetentionSource {
			digest, err := AuditDigest(event)
			if err != nil {
				t.Fatal(err)
			}
			return RetentionSource{Event: event, Digest: digest, Routing: []string{}}
		}
		result, err := BuildRetentionIdentities(scope, "completed", []RetentionSource{source(request), source(terminal)})
		if err != nil || len(result) != 2 {
			t.Fatal("retained assignment history refused", err)
		}
		drift := maps.Clone(terminal)
		actor := maps.Clone(fixture.Agent)
		assignment := maps.Clone(actor["assignment"].(map[string]any))
		assignment["workloadDigest"] = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"
		actor["assignment"], drift["actor"] = assignment, actor
		if _, err := BuildRetentionIdentities(scope, "completed", []RetentionSource{source(request), source(drift)}); !errors.Is(err, ErrAuditUnavailable) {
			t.Fatal("retained assignment accepted changed producer metadata", err)
		}
	})
}
