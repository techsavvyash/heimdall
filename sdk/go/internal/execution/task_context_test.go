package execution

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"os"
	"testing"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
	"github.com/techsavvyash/heimdall/sdk/go/internal/delegation"
)

func TestAuditedTaskContext(t *testing.T) {
	data, err := os.ReadFile("../../../../contracts/fixtures/execution-task-context.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixture struct {
		Contexts map[string]map[string]json.RawMessage
		Cases    []struct {
			Name, Audited, Current string
			Changes                map[string]json.RawMessage
			Allowed                bool
		}
	}
	if err := json.Unmarshal(data, &fixture); err != nil || len(fixture.Cases) == 0 {
		t.Fatal("empty or invalid task context fixture", err)
	}
	decode := func(t *testing.T, object map[string]json.RawMessage) delegation.ExecutionContext {
		t.Helper()
		encoded, err := json.Marshal(object)
		if err != nil {
			t.Fatal(err)
		}
		var result delegation.ExecutionContext
		if err := json.Unmarshal(encoded, &result); err != nil || result.ExecutionID == "" {
			t.Fatal("invalid task context", err)
		}
		return result
	}
	for _, test := range fixture.Cases {
		t.Run(test.Name, func(t *testing.T) {
			before := decode(t, fixture.Contexts[test.Audited])
			fields := maps.Clone(fixture.Contexts[test.Current])
			maps.Copy(fields, test.Changes)
			after := decode(t, fields)
			var want error
			if !test.Allowed {
				want = contract.ErrForbidden
			}
			if err := CheckTaskContext(t.Context(), before, after); !errors.Is(err, want) {
				t.Fatalf("wanted %v, got %v", want, err)
			}
		})
	}
}

func TestAuditedTaskContextKeepsCancellation(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	current := delegation.ExecutionContext{}
	if err := CheckTaskContext(ctx, current, current); !errors.Is(err, contract.ErrCancelled) {
		t.Fatalf("cancelled comparison returned %v", err)
	}
}
