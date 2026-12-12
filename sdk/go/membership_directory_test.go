package heimdall_test

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	heimdall "github.com/techsavvyash/heimdall/sdk/go"
	"github.com/techsavvyash/heimdall/sdk/go/internal/configuration"
	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
	"github.com/techsavvyash/heimdall/sdk/go/internal/postgres"
)

type memberDirectoryFixture struct {
	WorkspaceID, SiblingWorkspaceID, Reader, SecondReader, Agent, OwnerWithoutMemberTuple string
	ForeignIssuer, Permission, DisplayNamePermission                                      string
	Limit                                                                                 int
	Expected                                                                              map[string]struct {
		Kind        string
		Roles       []string
		DisplayName *string
	}
	Errors map[string]string
}

type directoryTuple struct {
	User     string `json:"user"`
	Relation string `json:"relation"`
	Object   string `json:"object"`
}

type directoryGraph struct {
	mu                          sync.Mutex
	tuples                      []directoryTuple
	reads                       atomic.Int64
	fault                       atomic.Bool
	base, key, storeID, modelID string
	artifact                    contract.TenantModel
	manifest                    contract.Manifest
}

func (g *directoryGraph) request(t *testing.T, path string, value any, status int, result any) {
	t.Helper()
	body, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	req, err := http.NewRequestWithContext(t.Context(), http.MethodPost, g.base+path, bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+g.key)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != status || json.NewDecoder(resp.Body).Decode(result) != nil {
		t.Fatalf("unexpected OpenFGA response from %s: %d", path, resp.StatusCode)
	}
}

func (g *directoryGraph) write(t *testing.T, action string, changes []directoryTuple) {
	t.Helper()
	if g.base != "" {
		g.request(t, "/stores/"+g.storeID+"/write", map[string]any{
			"authorization_model_id": g.modelID, action: map[string]any{"tuple_keys": changes},
		}, 200, &struct{}{})
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	if action == "writes" {
		g.tuples = append(g.tuples, changes...)
	} else {
		g.tuples = slices.DeleteFunc(g.tuples, func(tuple directoryTuple) bool { return slices.Contains(changes, tuple) })
	}
}

func (g *directoryGraph) serve(w http.ResponseWriter, r *http.Request) {
	g.reads.Add(1)
	w.Header().Set("Content-Type", "application/json")
	if strings.HasSuffix(r.URL.Path, "/read") && g.fault.Load() {
		w.WriteHeader(503)
		return
	}
	if g.base != "" {
		req, err := http.NewRequestWithContext(r.Context(), r.Method, g.base+r.URL.Path, r.Body)
		if err != nil {
			w.WriteHeader(500)
			return
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer "+g.key)
		response, err := http.DefaultClient.Do(req)
		if err != nil {
			w.WriteHeader(503)
			return
		}
		defer response.Body.Close()
		w.WriteHeader(response.StatusCode)
		_, _ = io.Copy(w, response.Body)
		return
	}
	if strings.HasSuffix(r.URL.Path, "/authorization-models/"+g.modelID) {
		model := map[string]any{"id": g.modelID}
		for key, value := range g.artifact.Model {
			model[key] = value
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"authorization_model": model})
		return
	}
	var query struct {
		Key         directoryTuple `json:"tuple_key"`
		Size        int            `json:"page_size"`
		Cursor      string         `json:"continuation_token"`
		Model       string         `json:"authorization_model_id"`
		Consistency string
	}
	if json.NewDecoder(r.Body).Decode(&query) != nil || query.Consistency != "HIGHER_CONSISTENCY" {
		w.WriteHeader(400)
		return
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	if strings.HasSuffix(r.URL.Path, "/read") {
		rows := []map[string]any{}
		for _, tuple := range g.tuples {
			if tuple.Object == query.Key.Object && (query.Key.User == "" || tuple.User == query.Key.User) &&
				(query.Key.Relation == "" || tuple.Relation == query.Key.Relation) {
				rows = append(rows, map[string]any{"key": tuple})
			}
		}
		start, end := 0, len(rows)
		next := ""
		if query.Cursor != "" {
			start, _ = strconv.Atoi(query.Cursor)
		}
		if start+query.Size < end {
			end = start + query.Size
			next = strconv.Itoa(end)
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"tuples": rows[min(start, end):end], "continuation_token": next})
		return
	}
	if strings.HasSuffix(r.URL.Path, "/check") && query.Model == g.modelID {
		relations := map[string]bool{}
		for _, tuple := range g.tuples {
			if tuple.Object == query.Key.Object && tuple.User == query.Key.User {
				relations[tuple.Relation] = true
			}
		}
		allowed := false
		for permission, relation := range g.artifact.Permissions {
			if relation == query.Key.Relation {
				for role, permissions := range g.manifest.Roles {
					allowed = allowed || (relations[g.artifact.Roles[role].Assignment] && slices.Contains(permissions, permission))
				}
			}
		}
		_ = json.NewEncoder(w).Encode(map[string]bool{"allowed": relations["member"] && allowed})
		return
	}
	w.WriteHeader(400)
}

func TestPublicMembershipDirectory(t *testing.T) {
	t.Parallel()
	raw, err := os.ReadFile("../../contracts/fixtures/membership-directory.json")
	if err != nil {
		t.Fatal(err)
	}
	var f memberDirectoryFixture
	if err := json.Unmarshal(raw, &f); err != nil {
		t.Fatal(err)
	}
	h := setupRuntime(t, "membership-directory", "directory-go")
	deployment, err := configuration.Parse(h.config, h.manifest)
	if err != nil {
		t.Fatal(err)
	}
	issuer := deployment.Config().Issuer
	graph := &directoryGraph{
		base: os.Getenv("HEIMDALL_TEST_MEMBER_DIRECTORY_OPENFGA"), key: os.Getenv("HEIMDALL_TEST_MEMBER_DIRECTORY_OPENFGA_KEY"),
		storeID: "directory-store", modelID: "directory-model", artifact: deployment.Artifact(), manifest: deployment.Manifest(),
	}
	if graph.base != "" {
		var store struct{ ID string }
		graph.request(t, "/stores", map[string]string{"name": "membership-directory-go"}, 201, &store)
		graph.storeID = store.ID
		var model struct {
			ID string `json:"authorization_model_id"`
		}
		graph.request(t, "/stores/"+store.ID+"/authorization-models", graph.artifact.Model, 201, &model)
		graph.modelID = model.ID
	}
	proxy := httptest.NewServer(http.HandlerFunc(graph.serve))
	defer proxy.Close()
	var config map[string]any
	if err := json.Unmarshal(h.config, &config); err != nil {
		t.Fatal(err)
	}
	config["openfga"] = map[string]string{"url": proxy.URL, "storeId": graph.storeID, "modelId": graph.modelID}
	h.config, _ = json.Marshal(config)

	role := func(role string) string { return graph.artifact.Roles[role].Assignment }
	tuple := func(issuer, subject, relation, workspace string) directoryTuple {
		id, err := contract.EncodeIdentity(issuer, subject)
		if err != nil {
			t.Fatal(err)
		}
		return directoryTuple{id, relation, "workspace:" + workspace}
	}
	north := func(subject, relation string) directoryTuple { return tuple(issuer, subject, relation, f.WorkspaceID) }
	graph.write(t, "writes", []directoryTuple{
		north(f.Reader, "member"), north(f.Reader, role("admin")), north(f.Reader, role("owner")),
		north(f.SecondReader, "member"), north(f.SecondReader, role("admin")), north(f.SecondReader, role("approver")),
		north(f.Agent, "member"), north(f.Agent, role("viewer")), north(f.OwnerWithoutMemberTuple, role("owner")),
		tuple(f.ForeignIssuer, "foreign", "member", f.WorkspaceID),
		tuple(issuer, "sibling-only", "member", f.SiblingWorkspaceID),
		tuple(issuer, f.Reader, "member", f.SiblingWorkspaceID),
		tuple(issuer, f.Reader, role("owner"), f.SiblingWorkspaceID),
		north("stale-role", role("viewer")),
	})

	ctx := t.Context()
	db := new(sql.DB) // Directory reads do not consult the mutation journal.
	var profileReads atomic.Int64
	var profileFault, kindFault, blocked, revoked, auditFault, strictSSO atomic.Bool
	const profileToken = "directory-profile-test-token"
	profile := func(w http.ResponseWriter, r *http.Request) bool {
		subject, ok := strings.CutPrefix(r.URL.Path, "/v2/users/")
		if !ok {
			return false
		}
		if r.Header.Get("Authorization") != "Bearer "+profileToken {
			if subject != f.Reader && subject != f.SecondReader {
				return false
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"user": map[string]any{
				"userId": subject, "state": "USER_STATE_ACTIVE", "human": map[string]any{},
			}})
			return true
		}
		profileReads.Add(1)
		if profileFault.Load() {
			w.WriteHeader(503)
			return true
		}
		expected := f.Expected[subject]
		if expected.DisplayName == nil {
			w.WriteHeader(404)
			return true
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"user": map[string]any{
			"userId": subject, "human": map[string]any{"profile": map[string]string{"displayName": *expected.DisplayName}},
			"email": "never-expose@example.test", "details": map[string]string{"resourceOwner": "never-expose-org"},
		}})
		return true
	}
	h.directoryProfiles.Store(&profile)
	h.options.Storage.Environment = deployment.Config().Environment
	h.options.Storage.Managed = &heimdall.ManagedStorage{
		Allows: func(context.Context, string) (bool, error) { return !blocked.Load(), nil },
		Source: func(heimdall.Identity) heimdall.WorkspaceSource {
			t.Error("the directory reads from OpenFGA")
			return nil
		},
		Workspace: func(_ context.Context, id string) (*postgres.ManagedWorkspace, error) {
			return &postgres.ManagedWorkspace{WorkspaceRecord: contract.WorkspaceRecord{
				WorkspaceScope: contract.WorkspaceScope{ProductID: "ledger", Environment: h.options.Storage.Environment, WorkspaceID: id},
				Lifecycle:      "active", MutationBlocked: blocked.Load(), CreatedAt: 1, UpdatedAt: 1,
			}, SchemaVersion: 1, Name: id, Revision: "1"}, nil
		},
		Operations: func(b postgres.OperationBinding) (*postgres.OperationRecords, error) {
			return postgres.NewRetainedOperationRecords(db, b, nil)
		},
	}
	h.options.Storage.Identity.Check = func(context.Context, heimdall.Identity) (bool, error) { return revoked.Load(), nil }
	h.options.TenantSSOPolicy = func(_ context.Context, tenant string) (*heimdall.TenantSSOPolicy, error) {
		if !strictSSO.Load() || tenant != f.WorkspaceID {
			return nil, nil
		}
		return &heimdall.TenantSSOPolicy{OrganizationID: "north-org", ProviderID: "north-sso", PolicyVersion: "p2", Protocol: "saml", MaxAgeMS: 60000}, nil
	}
	appendEvent := h.options.Storage.AppendAudit
	h.options.Storage.AppendAudit = func(ctx context.Context, event map[string]any) (heimdall.AuditReceipt, error) {
		if auditFault.Load() && event["outcome"] == "allow" {
			return heimdall.AuditReceipt{}, errors.New("audit outage")
		}
		return appendEvent(ctx, event)
	}
	h.options.MembershipDirectory = &heimdall.MembershipDirectoryOptions{
		Permission: f.Permission, ActiveKeyID: "directory", Keys: map[string][]byte{"directory": bytes.Repeat([]byte{7}, 32)},
		ResolveKind: func(_ context.Context, id heimdall.Identity) (string, error) {
			if kindFault.Load() {
				return "", nil
			}
			if id.Subject == f.Agent {
				return "agent", nil
			}
			return "human", nil
		},
		Zitadel: &heimdall.ZitadelMemberDirectoryOptions{
			DisplayNamePermission: f.DisplayNamePermission,
			Token: func(_ context.Context, scope heimdall.MembershipDirectoryScope) (string, error) {
				if scope != (heimdall.MembershipDirectoryScope{ProductID: "ledger", Environment: h.options.Storage.Environment, WorkspaceID: f.WorkspaceID}) {
					t.Error("incorrect profile scope")
					return "", errors.New("scope")
				}
				return profileToken, nil
			},
		},
	}
	open := func(policy string) (*heimdall.Client, *heimdall.Principal) {
		t.Helper()
		options := h.options
		options.PolicyVersion = policy
		client, err := heimdall.New(ctx, h.config, h.manifest, options)
		if err != nil {
			t.Fatal(err)
		}
		reader, err := client.Tokens().Verify(ctx, h.issue(f.Reader))
		if err != nil {
			t.Fatal(err)
		}
		return client, reader
	}
	client, reader := open("p1")
	other, err := client.Tokens().Verify(ctx, h.issue(f.SecondReader))
	if err != nil {
		t.Fatal(err)
	}
	directory := client.Tenant(f.WorkspaceID).Memberships()
	plain := heimdall.MemberQuery{Limit: f.Limit}
	enriched := heimdall.MemberQuery{Limit: f.Limit, Include: []string{"displayName"}}
	for _, query := range []heimdall.MemberQuery{plain, enriched} {
		seen := map[string]bool{}
		empty, terminal := false, false
		for range 20 {
			page, err := directory.List(ctx, reader, query)
			if err != nil || len(page.Items) > f.Limit {
				t.Fatal("member page", err)
			}
			for _, item := range page.Items {
				subject, err := contract.DecodeIdentity(item.Principal)
				want, ok := f.Expected[subject.Subject]
				if err != nil || !ok || subject.Issuer != issuer || seen[subject.Subject] {
					t.Fatal("unexpected or repeated subject", subject, err)
				}
				var name *string
				if len(query.Include) != 0 {
					name = want.DisplayName
				}
				expected := heimdall.Member{Principal: item.Principal, Kind: want.Kind, Status: "active", DirectRoles: want.Roles, DisplayName: name}
				if !reflect.DeepEqual(item, expected) {
					t.Fatal("unexpected item", item)
				}
				seen[subject.Subject] = true
			}
			if page.NextCursor == "" {
				terminal = true
				break
			}
			query.Cursor = page.NextCursor
			empty = empty || len(page.Items) == 0
		}
		if len(seen) != len(f.Expected) || !empty || !terminal {
			t.Fatal("missing member or continuation", seen, empty, terminal)
		}
	}
	if profileReads.Load() != 3 {
		t.Fatal("unexpected profile reads", profileReads.Load())
	}
	initial, err := directory.List(ctx, reader, enriched)
	if err != nil || initial.NextCursor == "" {
		t.Fatal("missing initial cursor", err)
	}
	enriched.Cursor = initial.NextCursor
	refuse := func(page heimdall.MemberPage, err error, code string) {
		t.Helper()
		var domain *heimdall.Error
		if !errors.As(err, &domain) || string(domain.Code) != f.Errors[code] || page.Items != nil || page.NextCursor != "" {
			t.Fatalf("%s (want %s): unexpected page or error: %v %v", code, f.Errors[code], page, err)
		}
	}
	reject := func(code string, members *heimdall.Memberships, actor *heimdall.Principal, query heimdall.MemberQuery) {
		t.Helper()
		page, err := members.List(ctx, actor, query)
		refuse(page, err, code)
	}
	beforeFailures := profileReads.Load()
	reject("copiedCursor", directory, other, enriched)
	reject("differentScope", client.Tenant(f.SiblingWorkspaceID).Memberships(), reader, enriched)
	reject("changedFields", directory, reader, heimdall.MemberQuery{Limit: f.Limit, Cursor: enriched.Cursor})
	reject("changedLimit", directory, reader, heimdall.MemberQuery{Limit: f.Limit + 1, Include: enriched.Include, Cursor: enriched.Cursor})
	tampered := enriched
	tampered.Cursor += "!"
	reject("tamperedCursor", directory, reader, tampered)
	nextClient, nextReader := open("p2")
	reject("changedPolicy", nextClient.Tenant(f.WorkspaceID).Memberships(), nextReader, enriched)
	revoked.Store(true)
	reject("revokedIdentity", directory, reader, enriched)
	revoked.Store(false)
	strictSSO.Store(true)
	beforeSSO := graph.reads.Load()
	reject("newSSOPolicy", directory, reader, enriched)
	if graph.reads.Load() != beforeSSO {
		t.Fatal("SSO denial contacted OpenFGA")
	}
	strictSSO.Store(false)
	blocked.Store(true)
	calls := graph.reads.Load()
	reject("blockedWorkspace", directory, reader, enriched)
	if graph.reads.Load() != calls {
		t.Fatal("blocked workspace contacted OpenFGA")
	}
	blocked.Store(false)
	graph.fault.Store(true)
	reject("graphOutage", directory, reader, plain)
	graph.fault.Store(false)
	kindFault.Store(true)
	reject("noKind", directory, reader, plain)
	kindFault.Store(false)
	if profileReads.Load() != beforeFailures {
		t.Fatal("refused page fetched profiles")
	}
	profileFault.Store(true)
	reject("profileOutage", directory, reader, heimdall.MemberQuery{Include: enriched.Include})
	profileFault.Store(false)
	auditFault.Store(true)
	reject("auditOutage", directory, reader, plain)
	auditFault.Store(false)
	cancelled, cancel := context.WithCancel(ctx)
	cancel()
	page, err := directory.List(cancelled, reader, plain)
	refuse(page, err, "cancelled")
	graph.write(t, "deletes", []directoryTuple{north(f.Reader, role("owner"))})
	beforeDenied := profileReads.Load()
	reject("profileDenied", directory, reader, enriched)
	if _, err := directory.List(ctx, reader, plain); err != nil {
		t.Fatal("plain read after field permission loss", err)
	}
	graph.write(t, "deletes", []directoryTuple{north(f.Reader, "member")})
	reject("directoryDenied", directory, reader, enriched)
	if profileReads.Load() != beforeDenied {
		t.Fatal("revoked reader fetched profiles")
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	outcomes := map[string]bool{}
	for _, event := range h.events {
		if event["action"] == "membership.list" {
			outcomes[event["outcome"].(string)] = true
			if attributes := event["attributes"].(map[string]any); len(attributes) != 0 {
				t.Fatal("profile data in audit")
			}
		}
	}
	for _, outcome := range []string{"requested", "allow", "deny", "invalid", "unavailable"} {
		if !outcomes[outcome] {
			t.Fatal("missing audit outcome", outcome)
		}
	}
}
