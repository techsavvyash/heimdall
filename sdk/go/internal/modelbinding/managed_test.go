package modelbinding

import (
	"encoding/json"
	"os"
	"testing"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

func TestExactTuple(t *testing.T) {
	raw, err := os.ReadFile("../../../../contracts/fixtures/graph-edge-reads.json")
	if err != nil {
		t.Fatal(err)
	}
	var f struct {
		Tuple contract.GraphTuple
		Cases []struct {
			Name, Raw string
			Allowed   *bool
		}
	}
	if err = json.Unmarshal(raw, &f); err != nil || len(f.Cases) == 0 {
		t.Fatal(err)
	}
	for _, tc := range f.Cases {
		t.Run(tc.Name, func(t *testing.T) {
			result, err := exactTuple([]byte(tc.Raw), f.Tuple)
			if tc.Allowed == nil {
				if result || err != contract.ErrUnavailable {
					t.Fatal("accepted ambiguous edge")
				}
			} else if err != nil || *tc.Allowed != result {
				t.Fatal(result, err)
			}
		})
	}
}
