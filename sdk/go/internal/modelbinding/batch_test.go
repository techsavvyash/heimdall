package modelbinding

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"sync"
	"testing"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

func TestCorrelatedResults(t *testing.T) {
	data, err := os.ReadFile("../../../../contracts/fixtures/permission-batch-v1.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct {
		Name, Raw string
		Expected  []bool
	}
	if err = json.Unmarshal(data, &cases); err != nil || len(cases) == 0 {
		t.Fatal("fixtures", err)
	}
	for _, tc := range cases {
		t.Run(tc.Name, func(t *testing.T) {
			got, err := correlatedResults([]byte(tc.Raw), []string{"one", "two"})
			if tc.Expected == nil {
				if err != contract.ErrUnavailable || got != nil {
					t.Fatal(got, err)
				}
			} else if err != nil || !slices.Equal(got, tc.Expected) {
				t.Fatal(got, err)
			}
		})
	}
}

func TestCheckBatch(t *testing.T) {
	seen := map[string]bool{}
	var mu sync.Mutex
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		var body struct {
			Model       string `json:"authorization_model_id"`
			Consistency string `json:"consistency"`
			Checks      []struct {
				ID  string                                  `json:"correlation_id"`
				Key struct{ User, Object, Relation string } `json:"tuple_key"`
			} `json:"checks"`
		}
		if json.NewDecoder(r.Body).Decode(&body) != nil || r.Method != "POST" || r.URL.Path != "/stores/store/batch-check" || body.Model != "model" || body.Consistency != "HIGHER_CONSISTENCY" || len(body.Checks) != 50 {
			t.Error("unexpected request")
			http.Error(w, "", 400)
			return
		}
		results := map[string]any{}
		for i, check := range body.Checks {
			if check.ID == "" || seen[check.ID] || check.Key.User != "user:alice" || check.Key.Object != "workspace:north" || check.Key.Relation != fmt.Sprintf("p_%d", i) {
				t.Error("mismatch", i)
			}
			seen[check.ID] = true
			results[check.ID] = map[string]any{"allowed": i%2 == 0}
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"result": results})
	}))
	defer srv.Close()
	p := &PinnedModel{config: Config{URL: srv.URL, StoreID: "store", ModelID: "model"}, client: srv.Client(), credential: func(context.Context) (string, error) { return "fixture", nil }}
	var names []string
	var want []bool
	p.compiled.Permissions = map[string]string{}
	for i := range 50 {
		name := fmt.Sprintf("edit%d", i)
		names = append(names, name)
		want = append(want, i%2 == 0)
		p.compiled.Permissions[name] = fmt.Sprintf("p_%d", i)
	}
	ctx := t.Context()
	for _, actions := range [][]string{nil, {"edit0", "edit0"}, {"unknown"}, append(slices.Clone(names), "other")} {
		if _, err := p.CheckBatch(ctx, "user:alice", "north", actions); err != contract.ErrInvalidArgument {
			t.Fatal(err)
		}
	}
	for range 2 {
		if got, err := p.CheckBatch(ctx, "user:alice", "north", names); err != nil || !slices.Equal(got, want) {
			t.Fatal(got, err)
		}
	}
	mu.Lock()
	defer mu.Unlock()
	if len(seen) != 100 {
		t.Fatal(len(seen))
	}
}
