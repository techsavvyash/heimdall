package heimdall_test

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"

	heimdall "github.com/techsavvyash/heimdall/sdk/go"
	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
	"github.com/techsavvyash/heimdall/sdk/go/internal/postgres"
)

type snapshotCase struct {
	Permissions, Requested, Allowed []string
	Chunks                          []int
	BatchSize                       int
}

func snapshotFixture(t *testing.T) snapshotCase {
	t.Helper()
	raw, err := os.ReadFile("../../contracts/fixtures/permission-snapshot-v1.json")
	var f snapshotCase
	if err != nil || json.Unmarshal(raw, &f) != nil || len(f.Permissions) != 40 {
		t.Fatal("snapshot fixture")
	}
	return f
}
func snapshotResponse(h *runtimeHarness, issuer string, w http.ResponseWriter, r *http.Request) {
	type key struct{ User, Object, Relation string }
	var request struct {
		Checks []struct {
			Key key    `json:"tuple_key"`
			ID  string `json:"correlation_id"`
		} `json:"checks"`
		Key         key    `json:"tuple_key"`
		Model       string `json:"authorization_model_id"`
		Consistency string
	}
	if json.NewDecoder(r.Body).Decode(&request) != nil || request.Model != "model-1" || request.Consistency != "HIGHER_CONSISTENCY" {
		w.WriteHeader(400)
		return
	}
	allowed := func(k key) bool {
		n, e := strconv.Atoi(strings.TrimPrefix(k.Relation, "p_"))
		user := "user:" + base64.RawURLEncoding.EncodeToString([]byte(`["`+issuer+`","runtime-user"]`))
		return k.User == user && k.Object == "workspace:acme" && e == nil && n%3 != 1
	}
	if strings.HasSuffix(r.URL.Path, "/check") {
		_ = json.NewEncoder(w).Encode(map[string]bool{"allowed": allowed(request.Key)})
		return
	}
	n := h.checks.Add(1)
	if len(request.Checks) < 1 || len(request.Checks) > 7 {
		w.WriteHeader(400)
		return
	}
	replies := make(map[string]any)
	for _, c := range request.Checks {
		replies[c.ID] = map[string]bool{"allowed": allowed(c.Key)}
	}
	if h.providerFault.Load() == "second" && n == 2 {
		delete(replies, request.Checks[0].ID)
	}
	_ = json.NewEncoder(w).Encode(map[string]any{"result": replies})
}

func TestPublicSnapshots(t *testing.T) {
	f := snapshotFixture(t)
	h := setupRuntime(t, "snapshots")
	h.options.PermissionBatchSize = f.BatchSize
	ctx := t.Context()
	auth, err := heimdall.New(ctx, h.config, h.manifest, h.options)
	if err != nil {
		t.Fatal(err)
	}
	actor, err := auth.Tokens().Verify(ctx, h.token)
	if err != nil {
		t.Fatal(err)
	}
	tenant := auth.Tenant("acme")
	decisions, err := tenant.CheckPermissions(ctx, actor, f.Requested)
	if err != nil || len(decisions) != 40 || int(h.checks.Load()) != len(f.Chunks) {
		t.Fatal(len(decisions), err, h.checks.Load())
	}
	verified := map[any]string{}
	if len(h.events) != 83 {
		t.Fatal(len(h.events))
	}
	parent := h.events[1]["decisionId"]
	for _, e := range h.events[2:82] {
		if e["parentDecisionId"] != parent {
			t.Fatal("item parent")
		}
		did := e["decisionId"]
		name := e["permission"].(string)
		if e["outcome"] == "requested" {
			if verified[did] != "" {
				t.Fatal("duplicate decision")
			}
			verified[did] = name
		} else {
			if verified[did] != name || (e["outcome"] == "allow") != slices.Contains(f.Allowed, name) {
				t.Fatal("bad item audit")
			}
			delete(verified, did)
		}
	}
	if len(verified) != 0 {
		t.Fatal("unpaired decisions")
	}
	for i, d := range decisions {
		one, err := tenant.Can(ctx, actor, d.Permission)
		if err != nil || d.Permission != f.Requested[i] || one != d.Allowed || one != slices.Contains(f.Allowed, d.Permission) {
			t.Fatal(i, d, err)
		}
	}
	if menu, err := tenant.Permissions(ctx, actor); err != nil || !slices.Equal(menu, f.Allowed) {
		t.Fatal(menu, err)
	}
	if menu, err := auth.Tenant("missing").Permissions(ctx, actor); err != nil || len(menu) > 0 {
		t.Fatal(menu, err)
	}
	before := h.checks.Load()
	if items, err := tenant.CheckPermissions(ctx, actor, nil); err != nil || len(items) > 0 {
		t.Fatal(items, err)
	}
	for _, actions := range [][]string{{"bogus"}, {"invoice.read", "invoice.read"}, make([]string, 257)} {
		if v, e := tenant.CheckPermissions(ctx, actor, actions); !errors.Is(e, heimdall.ErrInvalidArgument) || v != nil {
			t.Fatal(v, e)
		}
	}
	if _, e := tenant.CheckPermissions(ctx, &heimdall.Principal{}, nil); !errors.Is(e, heimdall.ErrUnauthenticated) {
		t.Fatal(e)
	}
	if h.checks.Load() != before {
		t.Fatal("unexpected request")
	}
}

func TestRefusePartialSnapshot(t *testing.T) {
	f := snapshotFixture(t)
	for fault, completed := range map[string]int{"second": 7, "audit": 39, "blocked": 0, "revision": 40} {
		t.Run(fault, func(t *testing.T) {
			h := setupRuntime(t, "snapshots")
			h.providerFault.Store(fault)
			h.options.PermissionBatchSize = f.BatchSize
			var rev atomic.Int64
			h.options.Storage.Managed = &heimdall.ManagedStorage{
				Source: func(heimdall.Identity) heimdall.WorkspaceSource { return nil },
				Allows: func(context.Context, string) (bool, error) { return true, nil },
				Workspace: func(context.Context, string) (*postgres.ManagedWorkspace, error) {
					revision := "1"
					if fault == "revision" {
						revision = strconv.Itoa(int(rev.Add(1)))
					}
					return &postgres.ManagedWorkspace{Revision: revision, WorkspaceRecord: contract.WorkspaceRecord{Lifecycle: "active", MutationBlocked: fault == "blocked"}}, nil
				},
			}
			var failed atomic.Bool
			appendAudit := h.options.Storage.AppendAudit
			h.options.Storage.AppendAudit = func(ctx context.Context, event map[string]any) (heimdall.AuditReceipt, error) {
				if fault == "audit" && event["parentDecisionId"] != nil && event["outcome"] == "allow" && !failed.Swap(true) {
					return heimdall.AuditReceipt{}, errors.New("offline")
				}
				return appendAudit(ctx, event)
			}
			ctx := t.Context()
			auth, err := heimdall.New(ctx, h.config, h.manifest, h.options)
			if err != nil {
				t.Fatal(err)
			}
			actor, err := auth.Tokens().Verify(ctx, h.token)
			if err != nil {
				t.Fatal(err)
			}
			expected := heimdall.ErrUnavailable
			if fault == "audit" {
				expected = heimdall.ErrAuditUnavailable
			}
			got, err := auth.Tenant("acme").Permissions(ctx, actor)
			if got != nil || !errors.Is(err, expected) {
				t.Fatal(got, err)
			}
			terminal := h.events[len(h.events)-1]
			if terminal["action"] != "permissions.list" || terminal["outcome"] != "unavailable" {
				t.Fatal("missing envelope")
			}
			n := 0
			for _, e := range h.events {
				if e["parentDecisionId"] != nil && (e["outcome"] == "allow" || e["outcome"] == "deny") {
					n++
				}
			}
			if n != completed {
				t.Fatal(n, completed)
			}
		})
	}
}
