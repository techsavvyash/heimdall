package contract

import (
	"encoding/json"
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
