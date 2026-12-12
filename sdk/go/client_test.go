package heimdall_test

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"github.com/golang-jwt/jwt/v5"
	heimdall "github.com/techsavvyash/heimdall/sdk/go"
	"github.com/techsavvyash/heimdall/sdk/go/internal/configuration"
	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
	postgres "github.com/techsavvyash/heimdall/sdk/go/postgres"
	"github.com/techsavvyash/heimdall/sdk/go/provisioning"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type membershipImportFixture struct {
	Operator, Target, MissingWorkspace, AllowedPermission, DeniedPermission, WriteFault string
	InitialRoles, ReplacementRoles                                                      []string
}

type runtimeHarness struct {
	directoryProfiles atomic.Pointer[func(http.ResponseWriter, *http.Request) bool]
	checks            atomic.Int64
	writes            atomic.Int64
	owners            atomic.Int64
	providerFault     atomic.Value
	config, manifest  []byte
	options           heimdall.Options
	token             string
	issue             func(string) string
	importFixture     membershipImportFixture
	mu                sync.Mutex
	events            []map[string]any
}

func setupRuntime(t *testing.T, failure string, environment ...string) *runtimeHarness {
	t.Helper()
	raw, e := os.ReadFile("../../contracts/fixtures/configuration-v1.json")
	if e != nil {
		t.Fatal(e)
	}
	var base struct {
		Config   map[string]any
		Manifest map[string]any
	}
	if json.Unmarshal(raw, &base) != nil {
		t.Fatal("fixtures")
	}
	if failure == "snapshots" {
		f := snapshotFixture(t)
		base.Manifest["permissions"] = f.Permissions
		base.Manifest["roles"].(map[string]any)["owner"] = f.Permissions
		base.Manifest["roles"].(map[string]any)["approver"] = f.Allowed
	}
	if failure == "resource" {
		raw, err := os.ReadFile("../../contracts/fixtures/resource-model-v1.json")
		if err != nil {
			t.Fatal(err)
		}
		var fixtures []struct{ Manifest map[string]any }
		if json.Unmarshal(raw, &fixtures) != nil {
			t.Fatal("resource fixtures")
		}
		base.Manifest = fixtures[0].Manifest
		base.Config["manifestVersion"] = base.Manifest["version"]
	}
	raw, e = os.ReadFile("../../contracts/fixtures/oidc-discovery.json")
	if e != nil {
		t.Fatal(e)
	}
	var discovery struct{ Metadata map[string]any }
	if json.Unmarshal(raw, &discovery) != nil {
		t.Fatal("metadata")
	}
	key, e := rsa.GenerateKey(rand.Reader, 2048)
	if e != nil {
		t.Fatal(e)
	}
	h := &runtimeHarness{}
	if len(environment) > 0 && environment[0] == "onboarding-go" {
		raw, err := os.ReadFile("../../contracts/fixtures/membership-import.json")
		if err != nil || json.Unmarshal(raw, &h.importFixture) != nil {
			t.Fatal("membership import fixture", err)
		}
	}
	h.providerFault.Store("none")
	var tupleMu sync.Mutex
	var tuples []map[string]string
	// Introspection reports this token's expiry, not a sliding response-time expiry.
	expiresAt := time.Now().Add(time.Hour).Unix()
	var issuer string
	var model map[string]any
	var ownerRelation, ownerEffective string
	var pinned struct{ URL, StoreID, ModelID, PrivateHTTPOrigin string }
	if len(environment) > 0 && environment[0] == "onboarding-go" && os.Getenv("HEIMDALL_TEST_PINNED_OPENFGA") != "" {
		var bindings map[string]struct{ URL, StoreID, ModelID, PrivateHTTPOrigin string }
		if json.Unmarshal([]byte(os.Getenv("HEIMDALL_TEST_PINNED_OPENFGA")), &bindings) != nil {
			t.Fatal("invalid pinned OpenFGA scope")
		}
		pinned = bindings["go"]
	}
	if failure == "resource" && os.Getenv("HEIMDALL_TEST_RESOURCE_RUNTIME") != "" {
		var bindings map[string]struct{ URL, StoreID, ModelID, PrivateHTTPOrigin string }
		if json.Unmarshal([]byte(os.Getenv("HEIMDALL_TEST_RESOURCE_RUNTIME")), &bindings) != nil {
			t.Fatal("resource pinned scope")
		}
		pinned = bindings["go"]
	}
	pinnedKey := os.Getenv("HEIMDALL_TEST_PINNED_OPENFGA_KEY")
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if serve := h.directoryProfiles.Load(); serve != nil && (*serve)(w, r) {
			return
		}
		if pinned.URL != "" && strings.HasPrefix(r.URL.Path, "/stores/") {
			fault := h.providerFault.Load()
			if strings.HasSuffix(r.URL.Path, "/read") && fault == "before_dispatch" {
				w.Header().Set("Retry-After", "5")
				w.WriteHeader(429)
				return
			}
			isWrite := strings.HasSuffix(r.URL.Path, "/write")
			if isWrite {
				h.writes.Add(1)
				if fault == "lost_before_apply" {
					panic(http.ErrAbortHandler)
				}
			}
			payload, err := io.ReadAll(r.Body)
			if err != nil {
				w.WriteHeader(500)
				return
			}
			forward := func(method, path string, payload []byte) (*http.Response, error) {
				req, err := http.NewRequestWithContext(r.Context(), method, pinned.URL+path, bytes.NewReader(payload))
				if err != nil {
					return nil, err
				}
				req.Header.Set("Authorization", "Bearer "+pinnedKey)
				req.Header.Set("Content-Type", "application/json")
				return http.DefaultClient.Do(req)
			}
			response, err := forward(r.Method, r.URL.Path, payload)
			if err != nil {
				w.WriteHeader(502)
				return
			}
			defer response.Body.Close()
			if isWrite && response.StatusCode == 200 {
				var write struct {
					Writes struct {
						Tuples []map[string]string `json:"tuple_keys"`
					}
					Deletes struct {
						Tuples []map[string]string `json:"tuple_keys"`
					}
				}
				if json.Unmarshal(payload, &write) != nil {
					w.WriteHeader(500)
					return
				}
				changes := append(write.Writes.Tuples, write.Deletes.Tuples...)
				read, _ := json.Marshal(map[string]any{"tuple_key": map[string]string{"object": changes[0]["object"], "relation": ownerRelation}, "consistency": "HIGHER_CONSISTENCY"})
				owners, err := forward("POST", "/stores/"+pinned.StoreID+"/read", read)
				if err != nil {
					w.WriteHeader(502)
					return
				}
				var result struct{ Tuples []json.RawMessage }
				decodeErr := json.NewDecoder(owners.Body).Decode(&result)
				owners.Body.Close()
				if owners.StatusCode != 200 || decodeErr != nil {
					w.WriteHeader(502)
					return
				}
				h.owners.Store(int64(len(result.Tuples)))
				if fault == "lost_response" || (fault == "lost_owner_delete" &&
					slices.ContainsFunc(write.Deletes.Tuples, func(tuple map[string]string) bool { return tuple["relation"] == ownerRelation })) {
					panic(http.ErrAbortHandler)
				}
			}
			w.WriteHeader(response.StatusCode)
			_, _ = io.Copy(w, response.Body)
			return
		}
		if failure == "snapshots" && (r.URL.Path == "/stores/store-1/batch-check" || r.URL.Path == "/stores/store-1/check") {
			snapshotResponse(h, issuer, w, r)
			return
		}
		var body any
		switch r.URL.Path {
		case "/.well-known/openid-configuration":
			if failure == "discovery" {
				w.WriteHeader(503)
			}
			body = discovery.Metadata
		case "/stores/store-1/authorization-models/model-1":
			body = map[string]any{"authorization_model": model}
		case "/stores/store-1/read":
			if h.providerFault.Load() == "before_dispatch" {
				w.Header().Set("Retry-After", "5")
				w.WriteHeader(429)
				return
			}
			var read struct {
				Key         map[string]string `json:"tuple_key"`
				Consistency string            `json:"consistency"`
			}
			if json.NewDecoder(r.Body).Decode(&read) != nil || read.Consistency != "HIGHER_CONSISTENCY" {
				w.WriteHeader(400)
				return
			}
			matching := []map[string]any{}
			tupleMu.Lock()
			for _, tuple := range tuples {
				if tuple["object"] == read.Key["object"] && (read.Key["relation"] == "" || tuple["relation"] == read.Key["relation"]) &&
					(read.Key["user"] == "" || tuple["user"] == read.Key["user"]) {
					matching = append(matching, map[string]any{"key": tuple})
				}
			}
			tupleMu.Unlock()
			body = map[string]any{"tuples": matching}
		case "/stores/store-1/write":
			var write struct {
				Writes struct {
					Tuples []map[string]string `json:"tuple_keys"`
				} `json:"writes"`
				Deletes struct {
					Tuples []map[string]string `json:"tuple_keys"`
				} `json:"deletes"`
			}
			if json.NewDecoder(r.Body).Decode(&write) != nil {
				w.WriteHeader(400)
				return
			}
			h.writes.Add(1)
			if h.providerFault.Load() == "lost_before_apply" {
				panic(http.ErrAbortHandler)
			}
			tupleMu.Lock()
			for _, target := range write.Deletes.Tuples {
				tuples = slices.DeleteFunc(tuples, func(tuple map[string]string) bool {
					return tuple["user"] == target["user"] && tuple["object"] == target["object"] && tuple["relation"] == target["relation"]
				})
			}
			tuples = append(tuples, write.Writes.Tuples...)
			object := ""
			for _, changes := range [][]map[string]string{write.Writes.Tuples, write.Deletes.Tuples} {
				if len(changes) > 0 {
					object = changes[0]["object"]
				}
			}
			var owners int64
			for _, tuple := range tuples {
				if tuple["object"] == object && tuple["relation"] == ownerRelation {
					owners++
				}
			}
			h.owners.Store(owners)
			tupleMu.Unlock()
			if h.providerFault.Load() == "lost_response" || (h.providerFault.Load() == "lost_owner_delete" &&
				slices.ContainsFunc(write.Deletes.Tuples, func(tuple map[string]string) bool { return tuple["relation"] == ownerRelation })) {
				panic(http.ErrAbortHandler)
			}
			body = map[string]any{}
		case "/stores/store-1/check":
			h.checks.Add(1)
			var check struct {
				Model       string `json:"authorization_model_id"`
				Consistency string
				Tuple       map[string]string `json:"tuple_key"`
				Contextual  struct {
					TupleKeys []map[string]string `json:"tuple_keys"`
				} `json:"contextual_tuples"`
			}
			user := "user:" + base64.RawURLEncoding.EncodeToString([]byte(`["`+issuer+`","runtime-user"]`))
			if json.NewDecoder(r.Body).Decode(&check) != nil || check.Model != "model-1" ||
				check.Consistency != "HIGHER_CONSISTENCY" || check.Tuple["user"] != user || !slices.Contains([]string{"member", "p_0", "e_0", "e_1", "e_2", "e_3", "d_0", "d_1", "d_2", "d_3"}, check.Tuple["relation"]) {
				w.WriteHeader(400)
				return
			}
			if failure == "resource" && strings.HasPrefix(check.Tuple["object"], "resource_") {
				digest := sha256.Sum256([]byte("acme:invoice-42"))
				object := "resource_invoice:" + hex.EncodeToString(digest[:])
				keys := check.Contextual.TupleKeys
				_ = json.NewEncoder(w).Encode(map[string]any{"allowed": check.Tuple["object"] == object && check.Tuple["relation"] == "p_0" &&
					len(keys) == 1 && keys[0]["object"] == object && keys[0]["user"] == "workspace:acme" && keys[0]["relation"] == "parent",
				})
				return
			}
			if check.Tuple["object"] == "workspace:outage" {
				w.WriteHeader(503)
				return
			}
			allowed := check.Tuple["object"] == "workspace:acme" && slices.Contains([]string{"member", "p_0", "e_1"}, check.Tuple["relation"])
			tupleMu.Lock()
			for _, tuple := range tuples {
				allowed = allowed || check.Tuple["object"] == tuple["object"] &&
					check.Tuple["relation"] == "member" && tuple["relation"] == "member"
			}
			tupleMu.Unlock()
			if strings.HasPrefix(check.Tuple["relation"], "d_") || check.Tuple["relation"] == ownerEffective {
				tupleMu.Lock()
				owner, member := false, false
				for _, tuple := range tuples {
					if tuple["object"] == check.Tuple["object"] && tuple["user"] == user {
						owner = owner || tuple["relation"] == ownerRelation
						member = member || tuple["relation"] == "member"
					}
				}
				tupleMu.Unlock()
				allowed = owner && member
			}
			body = map[string]any{"allowed": allowed}
		case "/oauth/v2/keys":
			body = map[string]any{"keys": []any{map[string]any{"kty": "RSA", "kid": "runtime", "alg": "RS256", "n": base64.RawURLEncoding.EncodeToString(key.N.Bytes()), "e": "AQAB"}}}
		case "/oauth/v2/introspect":
			subject := "runtime-user"
			_ = r.ParseForm()
			claims := jwt.MapClaims{}
			if _, _, err := jwt.NewParser().ParseUnverified(r.Form.Get("token"), claims); err == nil {
				if sub, _ := claims.GetSubject(); sub != "" && (failure == "membership-directory" || sub == h.importFixture.Target || sub == h.importFixture.Operator) {
					subject = sub
				}
			}
			body = map[string]any{"active": true, "iss": issuer, "sub": subject, "aud": "ledger-api", "exp": expiresAt}
		case "/v2/users/" + h.importFixture.Operator:
			body = map[string]any{"user": map[string]any{"userId": h.importFixture.Operator, "state": "USER_STATE_ACTIVE", "machine": map[string]any{}}}
		case "/v2/users/" + h.importFixture.Target:
			body = map[string]any{"user": map[string]any{"userId": h.importFixture.Target, "state": "USER_STATE_ACTIVE", "human": map[string]any{}}}
		case "/v2/users/runtime-user":
			body = map[string]any{"user": map[string]any{"userId": "runtime-user", "state": "USER_STATE_ACTIVE", "human": map[string]any{}}}
		case "/v2/users/member-to-administer":
			body = map[string]any{"user": map[string]any{"userId": "member-to-administer", "state": "USER_STATE_ACTIVE", "human": map[string]any{}, "details": map[string]string{"resourceOwner": "org-a"}}}
		case "/scim/v2/org-a/Users/member-to-administer":
			body = map[string]any{"id": "member-to-administer", "active": true, "externalId": "directory-key"}
		default:
			w.WriteHeader(404)
			body = map[string]any{}
		}
		_ = json.NewEncoder(w).Encode(body)
	}))
	t.Cleanup(server.Close)
	issuer = server.URL
	base.Config["issuer"] = issuer
	base.Config["transportProfile"] = "loopback"
	base.Config["openfga"].(map[string]any)["url"] = issuer
	base.Manifest["clients"].(map[string]any)["web"].(map[string]any)["transportProfile"] = "loopback"
	if len(environment) > 0 {
		base.Config["environment"] = environment[0]
	}
	if pinned.URL != "" {
		base.Config["environment"] = "onboarding-go-pinned"
		base.Config["openfga"].(map[string]any)["storeId"] = pinned.StoreID
		base.Config["openfga"].(map[string]any)["modelId"] = pinned.ModelID
		if pinned.PrivateHTTPOrigin != "" {
			// The Go test's loopback server forwards provider requests to the pinned service.
			base.Config["openfga"].(map[string]any)["privateHttpOrigin"] = issuer
		}
	}
	h.config, _ = json.Marshal(base.Config)
	h.manifest, _ = json.Marshal(base.Manifest)
	deployment, e := configuration.Parse(h.config, h.manifest)
	if e != nil {
		t.Fatal(e)
	}
	model = deployment.Artifact().Model
	ownerRole := deployment.Artifact().Roles[deployment.Manifest().OwnerRole]
	ownerRelation, ownerEffective = ownerRole.Assignment, ownerRole.Effective
	model["id"] = "model-1"
	if failure == "model" {
		model["id"] = "wrong"
	}
	for k, v := range map[string]string{"issuer": issuer, "jwks_uri": issuer + "/oauth/v2/keys", "authorization_endpoint": issuer + "/oauth/v2/authorize", "token_endpoint": issuer + "/oauth/v2/token", "introspection_endpoint": issuer + "/oauth/v2/introspect", "revocation_endpoint": issuer + "/oauth/v2/revoke"} {
		discovery.Metadata[k] = v
	}
	if failure == "issuer" {
		discovery.Metadata["issuer"] = issuer + "/"
	}
	if failure == "introspection" {
		discovery.Metadata["introspection_endpoint"] = issuer + "/unexpected"
	}
	h.issue = func(subject string) string {
		signed := jwt.NewWithClaims(jwt.SigningMethodRS256, jwt.MapClaims{"iss": issuer, "aud": "ledger-api", "sub": subject, "iat": time.Now().Unix(), "exp": expiresAt})
		signed.Header["kid"] = "runtime"
		value, err := signed.SignedString(key)
		if err != nil {
			t.Fatal(err)
		}
		return value
	}
	h.token = h.issue("runtime-user")
	h.options = heimdall.Options{PolicyVersion: "p1", Credentials: heimdall.Credentials{ClientSecret: func(context.Context) (string, error) { return "secret", nil }, OpenFGAKey: func(context.Context) (string, error) {
		if failure == "credential" {
			return "", errors.New("secret")
		}
		return "key", nil
	}}, Storage: heimdall.RuntimeStorage{ProductID: "ledger", Environment: "production", Ready: func(context.Context) error {
		if failure == "storage" {
			return errors.New("secret")
		}
		return nil
	}, Identity: heimdall.IdentityGate{Check: func(context.Context, heimdall.Identity) (bool, error) { return false, nil }, Invalidate: func(context.Context, heimdall.IdentityNegative) error { return nil }}, AppendAudit: func(_ context.Context, event map[string]any) (heimdall.AuditReceipt, error) {
		h.mu.Lock()
		defer h.mu.Unlock()
		h.events = append(h.events, event)
		digest, e := heimdall.AuditEventDigest(event)
		return heimdall.AuditReceipt{ProductID: event["productId"].(string), Environment: event["environment"].(string), EventID: event["eventId"].(string), RecordedAt: int64(event["recordedAt"].(float64)), PayloadDigest: digest}, e
	}}}
	if failure == "scope" {
		h.options.Storage.ProductID = "support"
	}
	if failure == "policy" {
		h.options.PolicyVersion = "bad\n"
	}
	if failure == "missing" {
		h.options.Storage.Ready = nil
	}
	return h
}

type resourceTestSource struct{}

func (resourceTestSource) Scan(_ context.Context, options heimdall.ScanOptions) (heimdall.ResourceCandidatePage, error) {
	id := "invoice-43"
	if options.After != "" {
		id = "invoice-42"
	}
	return heimdall.ResourceCandidatePage{
		Items:     []heimdall.ResourceCandidate{{Resource: heimdall.ResourceSummary{ID: id, Name: id}, Position: id}},
		Exhausted: options.After != "",
	}, nil
}

func TestRuntimeResourceCheck(t *testing.T) {
	h := setupRuntime(t, "resource")
	ctx := context.Background()
	if raw := os.Getenv("HEIMDALL_TEST_RESOURCE_RUNTIME"); raw != "" {
		var pinned map[string]struct{ URL, StoreID, ModelID string }
		if json.Unmarshal([]byte(raw), &pinned) != nil {
			t.Fatal("resource pinned scope")
		}
		binding := pinned["go"]
		cfg, err := configuration.Parse(h.config, h.manifest)
		if err != nil {
			t.Fatal(err)
		}
		user, err := contract.EncodeIdentity(cfg.Config().Issuer, "runtime-user")
		if err != nil {
			t.Fatal(err)
		}
		tuples := []map[string]string{}
		for _, r := range []string{"member", cfg.Artifact().Roles["approver"].Assignment} {
			tuples = append(tuples, map[string]string{"user": user, "relation": r, "object": "workspace:acme"})
		}
		payload, _ := json.Marshal(map[string]any{"authorization_model_id": binding.ModelID, "writes": map[string]any{"tuple_keys": tuples}})
		endpoint := binding.URL + "/stores/" + binding.StoreID + "/write"
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(payload))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer "+os.Getenv("HEIMDALL_TEST_PINNED_OPENFGA_KEY"))
		req.Header.Set("Content-Type", "application/json")
		response, err := (&http.Client{Timeout: 5 * time.Second}).Do(req)
		if err != nil {
			t.Fatal(err)
		}
		response.Body.Close()
		if response.StatusCode != 200 {
			t.Fatalf("seed resource model: %d", response.StatusCode)
		}
		h.options.Storage.Environment = "onboarding-go-pinned"
	}
	active := true
	auditAvailable := true
	h.options.ResourceAccess = func(_ context.Context, ref heimdall.ResourceRef) (bool, error) {
		return active && ref.WorkspaceID == "acme" && ref.ID == "invoice-42", nil
	}
	appendAudit := h.options.Storage.AppendAudit
	h.options.Storage.AppendAudit = func(ctx context.Context, event map[string]any) (heimdall.AuditReceipt, error) {
		if !auditAvailable && event["outcome"] == "allow" {
			return heimdall.AuditReceipt{}, errors.New("audit unavailable")
		}
		return appendAudit(ctx, event)
	}
	client, err := heimdall.New(ctx, h.config, h.manifest, h.options)
	if err != nil {
		t.Fatal(err)
	}
	actor, err := client.Tokens().Verify(ctx, h.token)
	if err != nil {
		t.Fatal(err)
	}
	invoice := client.Tenant("acme").Resource("invoice", "invoice-42")
	if err := invoice.Require(ctx, actor, "approve"); err != nil {
		t.Fatal(err)
	}
	if allowed, err := client.Tenant("globex").Resource("invoice", "invoice-42").Can(ctx, actor, "approve"); allowed || err != nil {
		t.Fatalf("cross-workspace result: %v %v", allowed, err)
	}
	if err := invoice.Require(ctx, nil, "approve"); !errors.Is(err, heimdall.ErrUnauthenticated) {
		t.Fatalf("unverified caller: %v", err)
	}
	if err := invoice.Require(ctx, actor, "missing"); !errors.Is(err, heimdall.ErrInvalidArgument) {
		t.Fatalf("undeclared permission: %v", err)
	}
	active = false
	if err := invoice.Require(ctx, actor, "approve"); !errors.Is(err, heimdall.ErrForbidden) {
		t.Fatalf("inactive resource: %v", err)
	}
	var outcomes []string
	for _, event := range h.events {
		if event["action"] == "invoice.approve" {
			target := event["target"].(map[string]any)
			if target["type"] != "resource_invoice" || target["id"] != "invoice-42" {
				t.Fatal("missing resource audit target")
			}
			outcomes = append(outcomes, event["outcome"].(string))
		}
	}
	if !slices.Equal(outcomes, []string{"requested", "allow", "requested", "deny", "requested", "deny"}) {
		t.Fatalf("audit: %v", outcomes)
	}
	active = true
	options := heimdall.ResourceDiscoveryOptions{
		Source: resourceTestSource{}, QueryKey: "open", ScanBudget: 1,
		ActiveKeyID: "cursor", Keys: map[string][]byte{"cursor": bytes.Repeat([]byte{5}, 32)},
	}
	unsupported := options
	unsupported.Conditions = func(context.Context, heimdall.ResourceDiscoveryRecord, *heimdall.Principal) (heimdall.ResourceConditions, error) {
		return heimdall.ResourceConditions{}, nil
	}
	if _, err := client.Tenant("acme").NewResourceDiscovery("invoice", "approve", unsupported); !errors.Is(err, heimdall.ErrInvalidArgument) {
		t.Fatalf("legacy resource discovery accepted managed conditions: %v", err)
	}
	discover, err := client.Tenant("acme").NewResourceDiscovery("invoice", "approve", options)
	if err != nil {
		t.Fatal(err)
	}
	first, err := discover.List(ctx, actor, heimdall.WorkspaceListOptions{})
	if err != nil || len(first.Items) != 0 || first.NextCursor == "" {
		t.Fatalf("sparse page: %v %v", first, err)
	}
	next := heimdall.WorkspaceListOptions{Cursor: first.NextCursor}
	second, err := discover.List(ctx, actor, next)
	if err != nil || len(second.Items) != 1 || second.Items[0].ID != "invoice-42" || second.NextCursor != "" {
		t.Fatalf("second page: %v %v", second, err)
	}
	wrong, err := client.Tenant("globex").NewResourceDiscovery("invoice", "approve", options)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := wrong.List(ctx, actor, next); !errors.Is(err, heimdall.ErrInvalidArgument) {
		t.Fatalf("cross-workspace cursor: %v", err)
	}
	options.QueryKey = "closed"
	wrong, err = client.Tenant("acme").NewResourceDiscovery("invoice", "approve", options)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := wrong.List(ctx, actor, next); !errors.Is(err, heimdall.ErrInvalidArgument) {
		t.Fatalf("cross-query cursor: %v", err)
	}
	auditAvailable = false
	if err := invoice.Require(ctx, actor, "approve"); !errors.Is(err, heimdall.ErrAuditUnavailable) {
		t.Fatalf("audit failure: %v", err)
	}
}

func TestRuntimeStartup(t *testing.T) {
	raw, e := os.ReadFile("../../contracts/fixtures/runtime-startup.json")
	if e != nil {
		t.Fatal(e)
	}
	var cases []struct{ Name, Failure, Expected string }
	if json.Unmarshal(raw, &cases) != nil {
		t.Fatal("cases")
	}
	for _, c := range cases {
		t.Run(c.Name, func(t *testing.T) {
			h := setupRuntime(t, c.Failure)
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			if c.Failure == "cancelled" {
				cancel()
			}
			client, e := heimdall.New(ctx, h.config, h.manifest, h.options)
			if c.Expected == "ready" {
				if e != nil || client == nil {
					t.Fatal(e)
				}
			} else if !errors.Is(e, contract.NewError(contract.Code(c.Expected), "")) {
				t.Fatal(e)
			}
			if len(h.events) != 0 {
				t.Fatal("startup emitted authentication")
			}
		})
	}
}
func TestPublicTokens(t *testing.T) {
	h := setupRuntime(t, "")
	client, e := heimdall.New(context.Background(), h.config, h.manifest, h.options)
	if e != nil {
		t.Fatal(e)
	}
	h.options.Storage.AppendAudit = nil
	h.options.Credentials.ClientSecret = nil
	p, e := client.Tokens().Verify(context.Background(), h.token)
	if e != nil || p.Identity().Subject != "runtime-user" || p.Kind() != "human" {
		t.Fatal(p, e)
	}
	if _, e = client.Tokens().Verify(context.Background(), "invalid"); !errors.Is(e, heimdall.ErrUnauthenticated) {
		t.Fatal(e)
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if len(h.events) != 2 || h.events[0]["outcome"] != "succeeded" || h.events[1]["outcome"] != "deny" {
		t.Fatal("audit outcomes")
	}
	var zero heimdall.Client
	if _, e = zero.Tokens().Verify(context.Background(), h.token); !errors.Is(e, heimdall.ErrInvalidArgument) {
		t.Fatal(e)
	}
}
func TestRuntimeDeadline(t *testing.T) {
	h := setupRuntime(t, "")
	release := make(chan struct{})
	defer close(release)
	h.options.Storage.Ready = func(context.Context) error { <-release; return nil }
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	if _, e := heimdall.New(ctx, h.config, h.manifest, h.options); !errors.Is(e, heimdall.ErrDeadlineExceeded) {
		t.Fatal(e)
	}
	h.options.Storage.AppendAudit = nil
	if _, e := heimdall.New(context.Background(), h.config, h.manifest, h.options); !errors.Is(e, heimdall.ErrInvalidArgument) {
		t.Fatal(e)
	}
}
func TestPublicAuditFailure(t *testing.T) {
	h := setupRuntime(t, "")
	h.options.Storage.AppendAudit = func(context.Context, map[string]any) (heimdall.AuditReceipt, error) {
		return heimdall.AuditReceipt{}, errors.New("sensitive store error")
	}
	client, e := heimdall.New(context.Background(), h.config, h.manifest, h.options)
	if e != nil {
		t.Fatal(e)
	}
	if p, e := client.Tokens().Verify(context.Background(), h.token); p != nil || !errors.Is(e, heimdall.ErrAuditUnavailable) {
		t.Fatal(p, e)
	}
}

func TestPostgresFactory(t *testing.T) {
	db, err := sql.Open("postgres", "postgres://unused")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	raw, err := os.ReadFile("../../contracts/fixtures/postgres-runtime.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct {
		Name, ProductID, Environment string
		AuditSinks                   []string
		Valid                        bool
	}
	if json.Unmarshal(raw, &cases) != nil {
		t.Fatal("fixture")
	}
	for _, c := range cases {
		t.Run(c.Name, func(t *testing.T) {
			storage, err := postgres.NewStorage(db, postgres.StorageOptions{ProductID: c.ProductID, Environment: c.Environment, AuditSinks: c.AuditSinks})
			if c.Valid {
				if err != nil || storage.ProductID != c.ProductID {
					t.Fatal(err)
				}
			} else if !errors.Is(err, heimdall.ErrInvalidArgument) {
				t.Fatal(err)
			}
		})
	}
	storage, err := postgres.NewStorage(db, postgres.StorageOptions{ProductID: "ledger", Environment: "production"})
	if err != nil {
		t.Fatal(err)
	}
	if err = storage.Ready(nil); !errors.Is(err, heimdall.ErrInvalidArgument) {
		t.Fatal(err)
	}
	if _, err = storage.AppendAudit(nil, nil); !errors.Is(err, heimdall.ErrInvalidArgument) {
		t.Fatal(err)
	}
	if _, err = storage.Identity.Check(nil, heimdall.Identity{}); !errors.Is(err, heimdall.ErrInvalidArgument) {
		t.Fatal(err)
	}
	if err = storage.Identity.Invalidate(nil, heimdall.IdentityNegative{}); !errors.Is(err, heimdall.ErrInvalidArgument) {
		t.Fatal(err)
	}
	if db.Stats().OpenConnections != 0 {
		t.Fatal("factory opened connection")
	}
}

type workspaceScan func(context.Context, heimdall.ScanOptions) (heimdall.CandidatePage, error)

func (scan workspaceScan) Scan(ctx context.Context, options heimdall.ScanOptions) (heimdall.CandidatePage, error) {
	return scan(ctx, options)
}

func TestPublicPostgresRuntime(t *testing.T) {
	url := os.Getenv("HEIMDALL_TEST_DATABASE_URL")
	if url == "" || os.Getenv("HEIMDALL_TEST_READ_PEER") != "" {
		t.Skip("public PostgreSQL runtime")
	}
	h := setupRuntime(t, "", "public-go")
	db, err := sql.Open("postgres", url+"&options=-c%20role%3Dheimdall_public_runtime")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	sinks := []string{"siem"}
	storage, err := postgres.NewStorage(db, postgres.StorageOptions{ProductID: "ledger", Environment: "public-go", AuditSinks: sinks,
		Sessions: &postgres.SessionStorageOptions{KeyUsageDB: db, ActiveKeyID: "k1", Keys: map[string][]byte{"k1": bytes.Repeat([]byte{7}, 32)}},
	})
	if err != nil {
		t.Fatal(err)
	}
	sinks[0] = "changed"
	h.options.Storage = storage
	ctx := context.Background()
	client, err := heimdall.New(ctx, h.config, h.manifest, h.options)
	if err != nil {
		t.Fatal(err)
	}
	options := heimdall.SessionOptions{CallbackURL: "https://other.example/callback", ReturnTo: "/workspaces", ZitadelAPIAudience: "api"}
	if _, err := client.NewSessions(ctx, options); !errors.Is(err, heimdall.ErrInvalidArgument) {
		t.Fatal(err)
	}
	options.CallbackURL = "https://ledger.example.com/auth/callback"
	sessions, err := client.NewSessions(ctx, options)
	if err != nil {
		t.Fatal(err)
	}
	recorder := httptest.NewRecorder()
	if err = sessions.Start(recorder, httptest.NewRequest(http.MethodGet, "https://ledger.example.com/auth/start", nil)); err != nil {
		t.Fatal(err)
	}
	if recorder.Code != 303 || !strings.HasPrefix(recorder.Header().Get("Set-Cookie"), "__Host-heimdall-") {
		t.Fatal("invalid login response")
	}
	var loginCount int
	if err = db.QueryRow("SELECT count(*) FROM heimdall.records WHERE environment='public-go' AND kind='login'").Scan(&loginCount); err != nil || loginCount != 1 {
		t.Fatal(loginCount, err)
	}
	actor, err := client.Tokens().Verify(ctx, h.token)
	if err != nil {
		t.Fatal(err)
	}
	if allowed, err := client.Tenant("acme").Can(ctx, actor, "invoice.approve"); err != nil || !allowed {
		t.Fatal(allowed, err)
	}
	if err := client.Tenant("globex").Require(ctx, actor, "invoice.approve"); !errors.Is(err, heimdall.ErrForbidden) {
		t.Fatal(err)
	}
	if allowed, err := client.Tenant("outage").Can(ctx, actor, "invoice.approve"); allowed || !errors.Is(err, heimdall.ErrUnavailable) {
		t.Fatal(allowed, err)
	}
	if allowed, err := client.Tenant("acme").Can(ctx, &heimdall.Principal{}, "invoice.approve"); allowed || !errors.Is(err, heimdall.ErrUnauthenticated) {
		t.Fatal(allowed, err)
	}
	if _, err = client.Tokens().Verify(ctx, "invalid"); !errors.Is(err, heimdall.ErrUnauthenticated) {
		t.Fatal(err)
	}
	if roles, err := client.Tenant("acme").Roles(ctx, actor); err != nil || !slices.Equal(roles, []string{"approver"}) {
		t.Fatal(roles, err)
	}
	if roles, err := client.Tenant("globex").Roles(ctx, actor); err != nil || len(roles) != 0 {
		t.Fatal(roles, err)
	}
	if roles, err := client.Tenant("outage").Roles(ctx, actor); !errors.Is(err, heimdall.ErrUnavailable) || roles != nil {
		t.Fatal(roles, err)
	}
	rows, err := db.Query("SELECT event->>'payload' FROM heimdall.audit_events WHERE environment='public-go'")
	if err != nil {
		t.Fatal(err)
	}
	var parent string
	var children []string
	for rows.Next() {
		var encoded string
		var event struct{ TenantID, Action, Outcome, DecisionID, ParentDecisionID string }
		if err := rows.Scan(&encoded); err != nil {
			rows.Close()
			t.Fatal(err)
		}
		payload, err := base64.RawURLEncoding.DecodeString(encoded)
		if err != nil || json.Unmarshal(payload, &event) != nil {
			rows.Close()
			t.Fatal("invalid audit envelope")
		}
		if event.TenantID != "acme" {
			continue
		}
		if event.Action == "roles.list" && event.Outcome == "requested" {
			parent = event.DecisionID
		}
		if event.ParentDecisionID != "" {
			children = append(children, event.ParentDecisionID)
		}
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	rows.Close()
	if parent == "" || len(children) != 8 {
		t.Fatal("missing linked role decisions")
	}
	for _, child := range children {
		if child != parent {
			t.Fatal("incorrect parent decision ID")
		}
	}
	discoveryOptions := heimdall.DiscoveryOptions{
		ScanBudget: 1, ActiveKeyID: "cursor", Keys: map[string][]byte{"cursor": bytes.Repeat([]byte{4}, 32)},
		Source: workspaceScan(func(_ context.Context, scan heimdall.ScanOptions) (heimdall.CandidatePage, error) {
			id := "globex"
			if scan.After == "globex" {
				id = "acme"
			}
			return heimdall.CandidatePage{Items: []heimdall.Candidate{{Workspace: heimdall.Workspace{ID: id, Name: "Shared name"}, Position: id}}, Exhausted: id != "globex"}, nil
		}),
	}
	discovery, err := client.NewWorkspaceDiscovery(discoveryOptions)
	if err != nil {
		t.Fatal(err)
	}
	sparse, err := discovery.List(ctx, actor, heimdall.WorkspaceListOptions{})
	if err != nil || len(sparse.Items) != 0 || !strings.HasPrefix(sparse.NextCursor, "hc1.") {
		t.Fatal("expected empty page with cursor", err)
	}
	page, err := discovery.List(ctx, actor, heimdall.WorkspaceListOptions{Cursor: sparse.NextCursor})
	if err != nil || !slices.Equal(page.Items, []heimdall.Workspace{{ID: "acme", Name: "Shared name"}}) || page.NextCursor != "" {
		t.Fatal("expected allowed workspace", err)
	}
	if _, err := discovery.List(ctx, actor, heimdall.WorkspaceListOptions{Cursor: sparse.NextCursor + "x"}); !errors.Is(err, heimdall.ErrInvalidArgument) {
		t.Fatal(err)
	}
	discoveryOptions.Source = workspaceScan(func(context.Context, heimdall.ScanOptions) (heimdall.CandidatePage, error) {
		return heimdall.CandidatePage{Items: []heimdall.Candidate{{Workspace: heimdall.Workspace{ID: "outage", Name: "Unavailable"}, Position: "outage"}}, Exhausted: true}, nil
	})
	unavailable, err := client.NewWorkspaceDiscovery(discoveryOptions)
	if err != nil {
		t.Fatal(err)
	}
	if page, err := unavailable.List(ctx, actor, heimdall.WorkspaceListOptions{}); !errors.Is(err, heimdall.ErrUnavailable) || page.NextCursor != "" || len(page.Items) != 0 {
		t.Fatal("expected failed page", err)
	}
	err = storage.Identity.Invalidate(ctx, heimdall.IdentityNegative{Identity: actor.Identity(), Context: "bearer", TokenDigest: strings.Repeat("a", 64), Reason: "identity_inactive"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = client.Tokens().Verify(ctx, h.token); !errors.Is(err, heimdall.ErrUnauthenticated) {
		t.Fatal(err)
	}
	var count int
	if err = db.QueryRow("SELECT count(*) FROM heimdall.audit_events WHERE product_id='ledger' AND environment='public-go'").Scan(&count); err != nil || count != 45 {
		t.Fatal(count, err)
	}
	if err = db.QueryRow("SELECT count(*) FROM heimdall.audit_deliveries WHERE product_id='ledger' AND environment='public-go' AND sink_id='siem'").Scan(&count); err != nil || count != 45 {
		t.Fatal(count, err)
	}
	if _, err = storage.AppendAudit(ctx, map[string]any{}); !errors.Is(err, heimdall.ErrInvalidArgument) {
		t.Fatal(err)
	}
	if err = db.PingContext(ctx); err != nil {
		t.Fatal(err)
	}
	db.Close()
	if _, err = heimdall.New(ctx, h.config, h.manifest, h.options); !errors.Is(err, heimdall.ErrUnavailable) {
		t.Fatal(err)
	}
}

func TestPublicManagedRuntime(t *testing.T) {
	dsn := os.Getenv("HEIMDALL_TEST_DATABASE_URL")
	if dsn == "" || os.Getenv("HEIMDALL_TEST_READ_PEER") != "" {
		t.Skip("managed PostgreSQL runtime")
	}
	h := setupRuntime(t, "", "managed-go")
	admin, err := sql.Open("postgres", dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer admin.Close()
	db, err := sql.Open("postgres", dsn+"&options=-c%20role%3Dheimdall_public_runtime")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	h.options.Storage, err = postgres.NewManagedStorage(db, postgres.StorageOptions{ProductID: "ledger", Environment: "managed-go"})
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	client, err := heimdall.New(ctx, h.config, h.manifest, h.options)
	if err != nil {
		t.Fatal(err)
	}
	actor, err := client.Tokens().Verify(ctx, h.token)
	if err != nil {
		t.Fatal(err)
	}
	identity := actor.Identity()
	principal := "user:" + base64.RawURLEncoding.EncodeToString([]byte(`["`+identity.Issuer+`","runtime-user"]`))
	if _, err = admin.Exec("INSERT INTO heimdall_managed.workspaces(product_id,environment,workspace_id,name,lifecycle,mutation_blocked,created_at,updated_at) VALUES('ledger','managed-go','acme','Acme','active',false,1,1)"); err != nil {
		t.Fatal(err)
	}
	if _, err = admin.Exec("INSERT INTO heimdall_managed.membership_candidates(product_id,environment,workspace_id,identity_hash,principal,observed_at) VALUES('ledger','managed-go','acme',sha256(convert_to($1,'UTF8')),$1,1)", principal); err != nil {
		t.Fatal(err)
	}
	options := heimdall.DiscoveryOptions{ActiveKeyID: "cursor", Keys: map[string][]byte{"cursor": make([]byte, 32)}}
	discovery, err := client.NewWorkspaceDiscovery(options)
	if err != nil {
		t.Fatal(err)
	}
	options.Source = workspaceScan(func(context.Context, heimdall.ScanOptions) (heimdall.CandidatePage, error) {
		return heimdall.CandidatePage{Exhausted: true}, nil
	})
	if _, err = client.NewWorkspaceDiscovery(options); !errors.Is(err, heimdall.ErrInvalidArgument) {
		t.Fatal(err)
	}
	tenant := client.Tenant("acme")
	if err := tenant.Require(ctx, actor, "invoice.approve"); err != nil {
		t.Fatal(err)
	}
	if roles, err := tenant.Roles(ctx, actor); err != nil || !slices.Equal(roles, []string{"approver"}) {
		t.Fatal(roles, err)
	}
	if page, err := discovery.List(ctx, actor, heimdall.WorkspaceListOptions{}); err != nil || !slices.Equal(page.Items, []heimdall.Workspace{{ID: "acme", Name: "Acme"}}) {
		t.Fatal(page, err)
	}
	count := h.checks.Load()
	if _, err = admin.Exec("UPDATE heimdall_managed.workspaces SET mutation_blocked=true WHERE environment='managed-go'"); err != nil {
		t.Fatal(err)
	}
	if err := tenant.Require(ctx, actor, "invoice.approve"); !errors.Is(err, heimdall.ErrForbidden) {
		t.Fatal(err)
	}
	if roles, err := tenant.Roles(ctx, actor); err != nil || len(roles) != 0 {
		t.Fatal(roles, err)
	}
	if page, err := discovery.List(ctx, actor, heimdall.WorkspaceListOptions{}); err != nil || len(page.Items) != 0 {
		t.Fatal(page, err)
	}
	if h.checks.Load() != count {
		t.Fatal("blocked workspace called OpenFGA")
	}
}

type loginStartStore struct {
	heimdall.SessionStore
	create func(string, []byte) (string, error)
}

func (s loginStartStore) Create(_ context.Context, key string, value []byte, _ int64) (string, error) {
	return s.create(key, value)
}

func TestPublicCustomSessionStore(t *testing.T) {
	h := setupRuntime(t, "")
	var reserved bool
	h.options.SessionStorage = &heimdall.SessionStoreOptions{
		ActiveKeyID: "k1", Keys: map[string][]byte{"k1": bytes.Repeat([]byte{7}, 32)},
		ReserveKeyUsage: func(context.Context, string) error { reserved = true; return nil },
		Store: loginStartStore{create: func(key string, value []byte) (string, error) {
			if !reserved || !strings.HasPrefix(key, "heimdall.v1|ledger|production|login|") ||
				!bytes.HasPrefix(value, []byte("hr1.k1.")) {
				return "", errors.New("missing scope, encryption or usage reservation")
			}
			return "1", nil
		}},
	}
	ctx := context.Background()
	client, err := heimdall.New(ctx, h.config, h.manifest, h.options)
	if err != nil {
		t.Fatal(err)
	}
	sessions, err := client.NewSessions(ctx, heimdall.SessionOptions{
		CallbackURL: "https://ledger.example.com/auth/callback", ReturnTo: "/workspaces", ZitadelAPIAudience: "zitadel",
	})
	if err != nil {
		t.Fatal(err)
	}
	w := httptest.NewRecorder()
	if err = sessions.Start(w, httptest.NewRequest("GET", "https://ledger.example.com/auth/start", nil)); err != nil || w.Code != 303 {
		t.Fatal(w.Code, err)
	}
}

func TestPublicManagedOnboarding(t *testing.T) {
	dsn := os.Getenv("HEIMDALL_TEST_DATABASE_URL")
	if dsn == "" || os.Getenv("HEIMDALL_TEST_READ_PEER") != "" {
		t.Skip("managed PostgreSQL runtime")
	}
	h := setupRuntime(t, "", "onboarding-go")
	environment, recoveryKey := "onboarding-go", "new-key"
	if os.Getenv("HEIMDALL_TEST_PINNED_OPENFGA") != "" {
		environment += "-pinned"
		recoveryKey = os.Getenv("HEIMDALL_TEST_PINNED_OPENFGA_KEY")
	}
	db, err := sql.Open("postgres", dsn+"&options=-c%20role%3Dheimdall_public_runtime")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	admin, err := sql.Open("postgres", dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer admin.Close()
	h.options.Storage, err = postgres.NewManagedStorage(db, postgres.StorageOptions{ProductID: "ledger", Environment: environment, AuditSinks: []string{"siem"}})
	if err != nil {
		t.Fatal(err)
	}
	var permit atomic.Bool
	var approvals atomic.Int64
	h.options.AuthorizeWorkspaceCreation = func(context.Context, *heimdall.Principal, string) (bool, error) {
		approvals.Add(1)
		return permit.Load(), nil
	}
	ctx := context.Background()
	client, err := heimdall.New(ctx, h.config, h.manifest, h.options)
	if err != nil {
		t.Fatal(err)
	}
	actor, err := client.Tokens().Verify(ctx, h.token)
	if err != nil {
		t.Fatal(err)
	}
	var fixture struct {
		Name, IdempotencyKey string
		Cases                []struct {
			Fault, Status, Reason string
			Writes                int64
		}
	}
	raw, err := os.ReadFile("../../contracts/fixtures/workspace-onboarding.json")
	if err != nil || json.Unmarshal(raw, &fixture) != nil {
		t.Fatal("onboarding fixture")
	}
	api := client.Onboarding()
	input := heimdall.WorkspaceCreateInput{Name: fixture.Name, IdempotencyKey: fixture.IdempotencyKey}
	if _, err := api.Create(ctx, actor, input); !errors.Is(err, heimdall.ErrForbidden) || h.writes.Load() != 0 {
		t.Fatal("creation policy denial", err)
	}
	permit.Store(true)
	other, err := heimdall.New(ctx, h.config, h.manifest, h.options)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := other.Onboarding().Create(ctx, actor, input); !errors.Is(err, heimdall.ErrUnauthenticated) {
		t.Fatal("accepted an actor from a different runtime", err)
	}
	restartedActor, err := other.Tokens().Verify(ctx, h.token)
	if err != nil {
		t.Fatal(err)
	}
	var active []string
	for _, item := range fixture.Cases {
		input.IdempotencyKey = fixture.IdempotencyKey + "-" + item.Fault
		before := h.writes.Load()
		h.providerFault.Store(item.Fault)
		if item.Fault == "activation_failure" {
			_, err := admin.Exec(`CREATE FUNCTION public.fail_onboarding_go() RETURNS trigger LANGUAGE plpgsql AS $$
			BEGIN IF NEW.environment='` + environment + `' AND NEW.lifecycle='active' THEN
			  RAISE EXCEPTION 'test activation failure'; END IF; RETURN NEW; END $$;
			CREATE TRIGGER fail_onboarding_go BEFORE UPDATE ON heimdall_managed.workspaces
			FOR EACH ROW EXECUTE FUNCTION public.fail_onboarding_go()`)
			if err != nil {
				t.Fatal(err)
			}
			_, createErr := api.Create(ctx, actor, input)
			_, cleanupErr := admin.Exec("DROP TRIGGER fail_onboarding_go ON heimdall_managed.workspaces; DROP FUNCTION public.fail_onboarding_go()")
			if createErr == nil || cleanupErr != nil {
				t.Fatal("activation failure", createErr, cleanupErr)
			}
		}
		result, err := api.Create(ctx, actor, input)
		if err != nil || result.Status != item.Status || result.Reason != item.Reason || h.writes.Load()-before != item.Writes {
			t.Fatal(item.Fault, result, err, h.writes.Load()-before)
		}
		permit.Store(false)
		count := approvals.Load()
		if again, err := api.Create(ctx, actor, input); err != nil || again != result || approvals.Load() != count {
			t.Fatal("idempotent status", again, err)
		}
		if _, err := api.Create(ctx, actor, heimdall.WorkspaceCreateInput{Name: "Changed", IdempotencyKey: input.IdempotencyKey}); !errors.Is(err, heimdall.ErrConflict) {
			t.Fatal("changed input", err)
		}
		if got, err := api.Get(ctx, actor, result.OperationID); err != nil || got != result {
			t.Fatal("operation status", got, err)
		}
		var state string
		var generation int64
		if err := admin.QueryRow("SELECT state,generation FROM heimdall_managed.operations WHERE environment='"+environment+"' AND operation_id=$1", result.OperationID).Scan(&state, &generation); err != nil {
			t.Fatal(err)
		}
		if item.Fault == "activation_failure" && state != "confirmed" {
			t.Fatal(state)
		}
		if item.Fault == "lost_response" || item.Fault == "lost_before_apply" {
			allowed, err := h.options.Storage.Managed.Allows(ctx, result.WorkspaceID)
			if state != "uncertain" || allowed || err != nil {
				t.Fatal("uncertain gate", state, allowed, err)
			}
		}
		h.providerFault.Store("none")
		if item.Fault == "before_dispatch" {
			early, err := other.Reconcile(ctx, heimdall.ReconcileOptions{MaxOperations: 1})
			if err != nil || len(early.Operations) != 0 {
				t.Fatal("early reconcile", early, err)
			}
			var delay int64
			if err := admin.QueryRow("SELECT next_attempt_at-updated_at FROM heimdall_managed.operations WHERE operation_id=$1", result.OperationID).Scan(&delay); err != nil || delay != 5000 {
				t.Fatal("missing backoff", delay, err)
			}
			if _, err := admin.Exec("UPDATE heimdall_managed.operations SET next_attempt_at=updated_at WHERE operation_id=$1", result.OperationID); err != nil {
				t.Fatal(err)
			}
		}
		reconciled, err := other.Reconcile(ctx, heimdall.ReconcileOptions{MaxOperations: 1})
		if err != nil {
			t.Fatal(err)
		}
		if state != "completed" {
			disposition, reason, attempted := "completed", "", 1
			if state == "uncertain" {
				disposition, reason, attempted = "blocked", "recovery_required", 0
			}
			want := heimdall.ReconcileOperation{OperationID: result.OperationID, Disposition: disposition, Reason: reason}
			if len(reconciled.Operations) != 1 || reconciled.Operations[0] != want || reconciled.Attempted != attempted {
				t.Fatal("reconcile", reconciled)
			}
		}
		resumed, err := other.Onboarding().Resume(ctx, restartedActor, result.OperationID)
		if err != nil {
			t.Fatal(item.Fault, err)
		}
		if item.Fault == "lost_response" || item.Fault == "lost_before_apply" {
			if resumed != result {
				t.Fatal("uncertain dispatch was resumed", resumed)
			}
			identity := actor.Identity()
			recovery := provisioning.WorkspaceRecoveryOptions{
				OperationID: result.OperationID, ExpectedGeneration: generation, PolicyVersion: "p1",
				InitiatingIssuer: identity.Issuer, InitiatingSubject: identity.Subject,
				RecoveryToken: recoveryKey, AuditSinks: []string{"siem"},
				VerifyQuiescence: func(context.Context, provisioning.WorkspaceRecoveryScope) (provisioning.WorkspaceRecoveryEvidence, error) {
					return provisioning.WorkspaceRecoveryEvidence{}, nil
				},
			}
			if _, err := provisioning.RecoverWorkspaceCreation(ctx, db, h.config, h.manifest, recovery); !errors.Is(err, heimdall.ErrForbidden) {
				t.Fatal("accepted missing quiescence proof", err)
			}
			recovery.VerifyQuiescence = func(_ context.Context, scope provisioning.WorkspaceRecoveryScope) (provisioning.WorkspaceRecoveryEvidence, error) {
				if scope.WorkspaceID != result.WorkspaceID || scope.Generation != generation {
					return provisioning.WorkspaceRecoveryEvidence{}, heimdall.ErrForbidden
				}
				return provisioning.WorkspaceRecoveryEvidence{OperatorID: "operator", EvidenceID: "drain-record"}, nil
			}
			recovered, err := provisioning.RecoverWorkspaceCreation(ctx, db, h.config, h.manifest, recovery)
			if err != nil || recovered.Status != "active" || recovered.WorkspaceID != result.WorkspaceID {
				t.Fatal("recovery", recovered, err)
			}
			if _, err := provisioning.RecoverWorkspaceCreation(ctx, db, h.config, h.manifest, recovery); !errors.Is(err, heimdall.ErrConflict) {
				t.Fatal("stale recovery", err)
			}
			active = append(active, recovered.WorkspaceID)
		} else {
			if resumed.Status != "active" {
				t.Fatal(item.Fault, resumed)
			}
			active = append(active, resumed.WorkspaceID)
		}
		writes := item.Writes
		if item.Fault == "before_dispatch" || item.Fault == "lost_before_apply" {
			writes++
		}
		if h.writes.Load()-before != writes {
			t.Fatal("unexpected remote replay", item.Fault)
		}
		permit.Store(true)
	}
	race := heimdall.WorkspaceCreateInput{Name: "Concurrent", IdempotencyKey: "concurrent-create"}
	beforeRace := h.writes.Load()
	type concurrentResult struct {
		status heimdall.WorkspaceOnboardingStatus
		err    error
	}
	out := make(chan concurrentResult, 4)
	for range 4 {
		go func() {
			status, err := api.Create(ctx, actor, race)
			out <- concurrentResult{status, err}
		}()
	}
	var opID, workspaceID string
	for range 4 {
		result := <-out
		if result.err != nil {
			t.Fatal(result.err)
		}
		if opID == "" {
			opID, workspaceID = result.status.OperationID, result.status.WorkspaceID
		}
		if opID != result.status.OperationID || workspaceID != result.status.WorkspaceID {
			t.Fatal("concurrent requests did not converge")
		}
	}
	winner, err := api.Get(ctx, actor, opID)
	if err != nil || winner.Status != "active" || h.writes.Load()-beforeRace != 1 {
		t.Fatal("concurrent dispatch", winner, err)
	}
	active = append(active, workspaceID)
	var mutation struct {
		Target                         string
		InitialRoles, ReplacementRoles []string
		UnknownRole                    string
		ConfirmedWrites                int64
		RecoveryCases                  []struct {
			Kind, Fault  string
			RepairWrites int64
			Candidates   int
		}
	}
	raw, err = os.ReadFile("../../contracts/fixtures/membership-administration.json")
	if err != nil || json.Unmarshal(raw, &mutation) != nil {
		t.Fatal("membership fixture")
	}
	members := client.Tenant(workspaceID).Memberships()
	target := heimdall.Identity{Issuer: actor.Identity().Issuer, Subject: mutation.Target}
	add := heimdall.MembershipRolesInput{MembershipInput: heimdall.MembershipInput{Target: target, IdempotencyKey: "add"}, Roles: mutation.InitialRoles}
	beforeChanges := h.writes.Load()
	added, err := members.Add(ctx, actor, add)
	if err != nil || added.Status != "confirmed" {
		t.Fatal("add", added, err)
	}
	afterAdd := h.writes.Load()
	unknown := heimdall.MembershipRolesInput{
		MembershipInput: heimdall.MembershipInput{Target: target, IdempotencyKey: "unconfigured-role"},
		Roles:           []string{mutation.UnknownRole},
	}
	if _, err := members.AssignRoles(ctx, actor, unknown); !errors.Is(err, heimdall.ErrInvalidArgument) || h.writes.Load() != afterAdd {
		t.Fatal("unconfigured role changed membership", err)
	}
	if again, err := members.Add(ctx, actor, add); err != nil || again != added {
		t.Fatal("replay", again, err)
	}
	replacement := add
	replacement.Roles = mutation.ReplacementRoles
	if _, err := members.Add(ctx, actor, replacement); !errors.Is(err, heimdall.ErrConflict) {
		t.Fatal("different input", err)
	}
	replacement.IdempotencyKey = "assign"
	if result, err := members.AssignRoles(ctx, actor, replacement); err != nil || result.Status != "confirmed" {
		t.Fatal("assign", result, err)
	}
	if _, err := members.Remove(ctx, actor, heimdall.MembershipInput{Target: actor.Identity(), IdempotencyKey: "owner-remove"}); !errors.Is(err, heimdall.ErrForbidden) {
		t.Fatal("owner removal", err)
	}
	if result, err := members.Remove(ctx, actor, heimdall.MembershipInput{Target: target, IdempotencyKey: "remove"}); err != nil || result.Status != "confirmed" {
		t.Fatal("remove", result, err)
	}
	if h.writes.Load()-beforeChanges != mutation.ConfirmedWrites {
		t.Fatal("unexpected write count")
	}
	var candidateCount int
	if err := admin.QueryRow("SELECT count(*) FROM heimdall_managed.membership_candidates WHERE environment='"+environment+"' AND workspace_id=$1", workspaceID).Scan(&candidateCount); err != nil || candidateCount != 1 {
		t.Fatal("candidate cleanup", candidateCount, err)
	}
	discovery, err := client.NewWorkspaceDiscovery(heimdall.DiscoveryOptions{ActiveKeyID: "cursor", Keys: map[string][]byte{"cursor": make([]byte, 32)}})
	if err != nil {
		t.Fatal(err)
	}
	page, err := discovery.List(ctx, actor, heimdall.WorkspaceListOptions{})
	if err != nil {
		t.Fatal(err)
	}
	var discovered []string
	for _, workspace := range page.Items {
		discovered = append(discovered, workspace.ID)
	}
	if !slices.Equal(discovered, active) {
		t.Fatal("candidate state", discovered, active)
	}
	for _, item := range mutation.RecoveryCases {
		before := h.writes.Load()
		h.providerFault.Store(item.Fault)
		input := heimdall.MembershipInput{Target: target, IdempotencyKey: "lost-" + item.Kind}
		mutate := func() (heimdall.MembershipStatus, error) {
			switch item.Kind {
			case "add_member":
				return members.Add(ctx, actor, heimdall.MembershipRolesInput{MembershipInput: input, Roles: mutation.InitialRoles})
			case "assign_roles":
				return members.AssignRoles(ctx, actor, heimdall.MembershipRolesInput{MembershipInput: input, Roles: mutation.ReplacementRoles})
			case "remove_member":
				return members.Remove(ctx, actor, input)
			default:
				t.Fatal("unexpected fixture kind", item.Kind)
				return heimdall.MembershipStatus{}, nil
			}
		}
		pending, err := mutate()
		if err != nil || pending.Status != "pending" || pending.Reason != "recovery_required" {
			t.Fatal("lost response", pending, err)
		}
		if again, err := mutate(); err != nil || again != pending {
			t.Fatal("quarantine replay", again, err)
		}
		if _, err := members.Remove(ctx, actor, heimdall.MembershipInput{Target: target, IdempotencyKey: "blocked"}); !errors.Is(err, heimdall.ErrForbidden) {
			t.Fatal("conflicting operation", err)
		}
		if allowed, err := h.options.Storage.Managed.Allows(ctx, workspaceID); err != nil || allowed {
			t.Fatal("workspace gate", err)
		}
		if h.writes.Load()-before != 1 {
			t.Fatal("unexpected write after quarantine")
		}
		var state string
		var generation int64
		if err := admin.QueryRow("SELECT state,generation FROM heimdall_managed.operations WHERE environment='"+environment+"' AND operation_id=$1", pending.OperationID).Scan(&state, &generation); err != nil || state != "uncertain" {
			t.Fatal("read quarantine", state, err)
		}
		identity := actor.Identity()
		options := provisioning.WorkspaceRecoveryOptions{
			OperationID: pending.OperationID, ExpectedGeneration: generation, PolicyVersion: "p1",
			InitiatingIssuer: identity.Issuer, InitiatingSubject: identity.Subject, RecoveryToken: recoveryKey, AuditSinks: []string{"siem"},
			VerifyQuiescence: func(context.Context, provisioning.WorkspaceRecoveryScope) (provisioning.WorkspaceRecoveryEvidence, error) {
				return provisioning.WorkspaceRecoveryEvidence{}, nil
			},
		}
		h.providerFault.Store("none")
		if _, err := provisioning.RecoverMembership(ctx, db, h.config, h.manifest, options); !errors.Is(err, heimdall.ErrForbidden) {
			t.Fatal("missing proof", err)
		}
		options.VerifyQuiescence = func(_ context.Context, scope provisioning.WorkspaceRecoveryScope) (provisioning.WorkspaceRecoveryEvidence, error) {
			if scope.WorkspaceID != workspaceID || scope.OperationID != pending.OperationID || scope.Kind != item.Kind || scope.Generation != generation {
				return provisioning.WorkspaceRecoveryEvidence{}, heimdall.ErrForbidden
			}
			return provisioning.WorkspaceRecoveryEvidence{OperatorID: "operator", EvidenceID: "membership-drain"}, nil
		}
		recovered, err := provisioning.RecoverMembership(ctx, db, h.config, h.manifest, options)
		if err != nil || recovered.Status != "confirmed" || recovered.OperationID != pending.OperationID || recovered.WorkspaceID != workspaceID {
			t.Fatal("recover membership", recovered, err)
		}
		if _, err := provisioning.RecoverMembership(ctx, db, h.config, h.manifest, options); !errors.Is(err, heimdall.ErrConflict) {
			t.Fatal("stale recovery", err)
		}
		if again, err := mutate(); err != nil || again.OperationID != pending.OperationID || again.Status != "confirmed" {
			t.Fatal("completed replay", again, err)
		}
		if allowed, err := h.options.Storage.Managed.Allows(ctx, workspaceID); err != nil || !allowed {
			t.Fatal("workspace gate after recovery", err)
		}
		if h.writes.Load()-before != 1+item.RepairWrites {
			t.Fatal("unexpected recovery write count")
		}
		if err := admin.QueryRow("SELECT count(*) FROM heimdall_managed.membership_candidates WHERE environment='"+environment+"' AND workspace_id=$1", workspaceID).Scan(&candidateCount); err != nil || candidateCount != item.Candidates {
			t.Fatal("candidate recovery", candidateCount, err)
		}
	}
	var ownership struct {
		Cases []struct {
			Fault                         string
			OwnersAfterFault, TotalWrites int64
		}
	}
	raw, err = os.ReadFile("../../contracts/fixtures/ownership-transfer.json")
	if err != nil || json.Unmarshal(raw, &ownership) != nil {
		t.Fatal("ownership fixture")
	}
	for _, scenario := range ownership.Cases {
		created, err := api.Create(ctx, actor, heimdall.WorkspaceCreateInput{Name: scenario.Fault, IdempotencyKey: "workspace-" + scenario.Fault})
		if err != nil || created.Status != "active" {
			t.Fatal("create workspace", created, err)
		}
		tenant := client.Tenant(created.WorkspaceID)
		operations := tenant.Memberships()
		input := heimdall.MembershipInput{Target: target, IdempotencyKey: "transfer-" + scenario.Fault}
		if _, err := operations.TransferOwnership(ctx, actor, input); !errors.Is(err, heimdall.ErrConflict) {
			t.Fatal("nonmember target", err)
		}
		if _, err := operations.Add(ctx, actor, heimdall.MembershipRolesInput{
			MembershipInput: heimdall.MembershipInput{Target: target, IdempotencyKey: "prepare-" + scenario.Fault}, Roles: mutation.InitialRoles,
		}); err != nil {
			t.Fatal("prepare recipient", err)
		}
		if _, err := operations.TransferOwnership(ctx, actor, heimdall.MembershipInput{Target: actor.Identity(), IdempotencyKey: "self-" + scenario.Fault}); !errors.Is(err, heimdall.ErrInvalidArgument) {
			t.Fatal("self transfer", err)
		}
		before := h.writes.Load()
		h.providerFault.Store(scenario.Fault)
		pending, err := operations.TransferOwnership(ctx, actor, input)
		if err != nil || pending.Reason != "recovery_required" || h.owners.Load() != scenario.OwnersAfterFault {
			t.Fatal("transfer quarantine", pending, err, h.owners.Load())
		}
		if again, err := operations.TransferOwnership(ctx, actor, input); err != nil || again != pending {
			t.Fatal("quarantine replay", again, err)
		}
		if allowed, err := h.options.Storage.Managed.Allows(ctx, created.WorkspaceID); err != nil || allowed {
			t.Fatal("gate", err)
		}
		var generation int64
		if err := admin.QueryRow("SELECT generation FROM heimdall_managed.operations WHERE environment='"+environment+"' AND operation_id=$1", pending.OperationID).Scan(&generation); err != nil {
			t.Fatal(err)
		}
		h.providerFault.Store("none")
		result, err := provisioning.RecoverOwnershipTransfer(ctx, db, h.config, h.manifest, provisioning.WorkspaceRecoveryOptions{
			OperationID: pending.OperationID, ExpectedGeneration: generation, PolicyVersion: "p1",
			InitiatingIssuer: actor.Identity().Issuer, InitiatingSubject: actor.Identity().Subject, RecoveryToken: recoveryKey, AuditSinks: []string{"siem"},
			VerifyQuiescence: func(_ context.Context, scope provisioning.WorkspaceRecoveryScope) (provisioning.WorkspaceRecoveryEvidence, error) {
				if scope.Kind != "transfer_owner" {
					return provisioning.WorkspaceRecoveryEvidence{}, heimdall.ErrForbidden
				}
				return provisioning.WorkspaceRecoveryEvidence{OperatorID: "operator", EvidenceID: "ownership-drain"}, nil
			},
		})
		if err != nil || result.Status != "confirmed" || h.owners.Load() != 1 || h.writes.Load()-before != scenario.TotalWrites {
			t.Fatal("recovered transfer", result, err, h.owners.Load())
		}
		if again, err := operations.TransferOwnership(ctx, actor, input); err != nil || again.Status != "confirmed" || again.OperationID != pending.OperationID {
			t.Fatal("completed replay", again, err)
		}
		if allowed, err := h.options.Storage.Managed.Allows(ctx, created.WorkspaceID); err != nil || !allowed {
			t.Fatal("completed gate", err)
		}
		if roles, err := tenant.Roles(ctx, actor); err != nil || len(roles) != 0 {
			t.Fatal("former owner roles", roles, err)
		}
	}
	var recoveryCount int
	if err := admin.QueryRow(`SELECT count(*) FROM heimdall.audit_events WHERE environment='` + environment + `'
		AND convert_from(decode(translate(event->>'payload','-_','+/') ||
		repeat('=', (4-length(event->>'payload')%4)%4), 'base64'),'UTF8')::jsonb
		->>'requestId' IN ('drain-record','membership-drain','ownership-drain')`).Scan(&recoveryCount); err != nil || recoveryCount != 21 {
		t.Fatal("recovery audit", recoveryCount, err)
	}
	var count int
	if err := admin.QueryRow("SELECT count(*) FROM heimdall.audit_deliveries WHERE environment='" + environment + "' AND sink_id='siem'").Scan(&count); err != nil || count <= 20 {
		t.Fatal("audit routing", count, err)
	}
	checkDirectoryTuples := func(roles []string) {
		if os.Getenv("HEIMDALL_TEST_PINNED_OPENFGA") == "" {
			return
		}
		deployment, err := configuration.Parse(h.config, h.manifest)
		if err != nil {
			t.Fatal(err)
		}
		var cfg struct{ OpenFGA struct{ URL, StoreID string } }
		if json.Unmarshal(h.config, &cfg) != nil {
			t.Fatal("invalid runtime binding")
		}
		user, err := contract.EncodeIdentity(target.Issuer, target.Subject)
		if err != nil {
			t.Fatal(err)
		}
		body, _ := json.Marshal(map[string]any{
			"tuple_key":   map[string]string{"user": user, "object": "workspace:" + workspaceID},
			"consistency": "HIGHER_CONSISTENCY",
		})
		req, err := http.NewRequestWithContext(ctx, "POST", cfg.OpenFGA.URL+"/stores/"+cfg.OpenFGA.StoreID+"/read", bytes.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		var result struct {
			Tuples []struct{ Key struct{ Relation string } }
		}
		if resp.StatusCode != 200 || json.NewDecoder(resp.Body).Decode(&result) != nil {
			t.Fatal("pinned OpenFGA tuple read failed")
		}
		var actual, expected []string
		for _, tuple := range result.Tuples {
			actual = append(actual, tuple.Key.Relation)
		}
		if len(roles) != 0 {
			expected = append(expected, "member")
		}
		for _, role := range roles {
			expected = append(expected, deployment.Artifact().Roles[role].Assignment)
		}
		slices.Sort(actual)
		slices.Sort(expected)
		if !slices.Equal(actual, expected) {
			t.Fatal("unexpected directory tuples", actual, expected)
		}
	}
	directory, err := postgres.NewDirectoryCleanup(db, "ledger", environment, target.Issuer, "org-a", "loopback")
	if err != nil {
		t.Fatal(err)
	}
	rawIdentity, err := json.Marshal([]string{target.Issuer, target.Subject})
	if err != nil {
		t.Fatal(err)
	}
	var revision string
	if err := admin.QueryRow(`INSERT INTO heimdall_directory.deactivations(product_id,environment,identity_hash,issuer,subject,organization_id,observed_at,reason)
VALUES('ledger',$1,sha256(convert_to($2,'UTF8')),$3,$4,'org-a',1,'inactive') RETURNING revision::text`,
		environment, "user:"+base64.RawURLEncoding.EncodeToString(rawIdentity), target.Issuer, target.Subject).Scan(&revision); err != nil {
		t.Fatal(err)
	}
	enroll, err := postgres.NewDirectoryEnrollment(db, "ledger", environment, provisioning.DirectoryReaderOptions{Issuer: target.Issuer, OrganizationID: "org-a", Token: "viewer", TransportProfile: "loopback"})
	if err != nil {
		t.Fatal(err)
	}
	enrollment := postgres.DirectoryEnrollmentInput{Subject: target.Subject, WorkspaceID: workspaceID, RuleID: "employee-v1", Roles: mutation.InitialRoles}
	granted, err := enroll(ctx, client, actor, enrollment)
	if err != nil || granted.Status != "confirmed" {
		t.Fatal("directory enrollment", granted, err)
	}
	checkDirectoryTuples(enrollment.Roles)
	if again, err := enroll(ctx, client, actor, enrollment); err != nil || again != granted {
		t.Fatal("directory enrollment retry", again, err)
	}
	changed := enrollment
	changed.Roles = nil
	if _, err := enroll(ctx, client, actor, changed); !errors.Is(err, heimdall.ErrConflict) {
		t.Fatal("directory enrollment plan changed", err)
	}
	changed.RuleID = "other-rule"
	if _, err := enroll(ctx, client, actor, changed); !errors.Is(err, heimdall.ErrConflict) {
		t.Fatal("existing membership adopted by another rule", err)
	}
	var operation string
	if err := admin.QueryRow("SELECT operation_id FROM heimdall_directory.enrollments WHERE environment=$1 AND operation_id IS NOT NULL", environment).Scan(&operation); err != nil || operation != granted.OperationID {
		t.Fatal("directory provenance missing", err)
	}
	overlapping := postgres.DirectoryEnrollmentInput{Subject: target.Subject, WorkspaceID: workspaceID, RuleID: "auditors-v1", Roles: []string{"approver", "viewer"}, ExpectedDirectRoles: []string{"viewer"}}
	stale := overlapping
	stale.RuleID, stale.ExpectedDirectRoles = "stale-rule", []string{}
	if _, err := enroll(ctx, client, actor, stale); !errors.Is(err, heimdall.ErrConflict) {
		t.Fatal("directory enrollment accepted stale direct roles", err)
	}
	shared, err := enroll(ctx, client, actor, overlapping)
	if err != nil || shared.Status != "confirmed" {
		t.Fatal("overlapping directory enrollment", shared, err)
	}
	if again, err := enroll(ctx, client, actor, overlapping); err != nil || again != shared {
		t.Fatal("overlapping directory enrollment replay", again, err)
	}
	var contribution, baseline string
	if err := admin.QueryRow("SELECT (plan->1)::text,(plan->2)::text FROM heimdall_directory.enrollments WHERE environment=$1 AND operation_id=$2", environment, shared.OperationID).Scan(&contribution, &baseline); err != nil || contribution != `["approver", "viewer"]` || baseline != `["viewer"]` {
		t.Fatal("overlapping directory enrollment provenance", contribution, baseline, err)
	}
	if _, err := directory.Reconcile(ctx, client, actor, target.Subject, revision, []string{workspaceID}); !errors.Is(err, heimdall.ErrConflict) {
		t.Fatal("directory removal without local denial", err)
	}
	if err := h.options.Storage.Identity.Invalidate(ctx, heimdall.IdentityNegative{
		Identity: target, Context: "bearer", TokenDigest: strings.Repeat("0", 64), Reason: "identity_inactive",
	}); err != nil {
		t.Fatal("directory deny", err)
	}
	if _, err := enroll(ctx, client, actor, enrollment); !errors.Is(err, heimdall.ErrConflict) {
		t.Fatal("denied subject enrollment", err)
	}
	revoke := heimdall.DirectoryGrantRevocation{
		Target: target, IdempotencyKey: "revoke-directory-roles",
		DirectoryRevocationInput: provisioning.DirectoryRevocationInput{
			RuleID: "employee-v1", OwnerRole: "owner", CurrentRoles: []string{"approver"},
			Sources: []provisioning.DirectoryGrantSource{
				{Kind: "directory", RuleID: "employee-v1", Roles: mutation.InitialRoles},
				{Kind: "independent", Roles: []string{}},
				{Kind: "directory", RuleID: "auditors-v1", Roles: overlapping.Roles},
			},
		},
	}
	if _, err := members.RevokeDirectoryGrant(ctx, actor, revoke); !errors.Is(err, heimdall.ErrConflict) {
		t.Fatal("stale directory roles", err)
	}
	revoke.CurrentRoles = []string{"approver", "viewer"}
	revoked, err := members.RevokeDirectoryGrant(ctx, actor, revoke)
	if err != nil || revoked.Status != "confirmed" {
		t.Fatal("directory role revocation", revoked, err)
	}
	if again, err := members.RevokeDirectoryGrant(ctx, actor, revoke); err != nil || again != revoked {
		t.Fatal("directory role revocation replay", again, err)
	}
	h.providerFault.Store("lost_response")
	beforeCleanup := h.writes.Load()
	pending, err := directory.Reconcile(ctx, client, actor, target.Subject, revision, []string{workspaceID})
	if err != nil || pending == nil || pending.Status != "pending" || pending.Reason != "recovery_required" {
		t.Fatal("directory removal", pending, err)
	}
	if items, err := directory.Pending(ctx, "", 1); err != nil || len(items) != 1 {
		t.Fatal("directory item was acknowledged", items, err)
	}
	if _, err := directory.Reconcile(ctx, client, actor, target.Subject, revision, nil); !errors.Is(err, heimdall.ErrConflict) {
		t.Fatal("directory plan changed", err)
	}
	if again, err := directory.Reconcile(ctx, client, actor, target.Subject, revision, []string{workspaceID}); err != nil || again == nil || *again != *pending {
		t.Fatal("directory retry", again, err)
	}
	var generation int64
	if err := admin.QueryRow("SELECT generation FROM heimdall_managed.operations WHERE environment=$1 AND operation_id=$2", environment, pending.OperationID).Scan(&generation); err != nil {
		t.Fatal(err)
	}
	h.providerFault.Store("none")
	_, err = provisioning.RecoverMembership(ctx, db, h.config, h.manifest, provisioning.WorkspaceRecoveryOptions{
		OperationID: pending.OperationID, ExpectedGeneration: generation, PolicyVersion: "p1",
		InitiatingIssuer: actor.Identity().Issuer, InitiatingSubject: actor.Identity().Subject,
		RecoveryToken: recoveryKey, AuditSinks: []string{"siem"},
		VerifyQuiescence: func(context.Context, provisioning.WorkspaceRecoveryScope) (provisioning.WorkspaceRecoveryEvidence, error) {
			return provisioning.WorkspaceRecoveryEvidence{OperatorID: "operator", EvidenceID: "directory-drain"}, nil
		},
	})
	if err != nil {
		t.Fatal("directory recovery", err)
	}
	for range 2 {
		if result, err := directory.Reconcile(ctx, client, actor, target.Subject, revision, []string{workspaceID}); err != nil || result != nil {
			t.Fatal("directory acknowledgement", result, err)
		}
	}
	if items, err := directory.Pending(ctx, "", 1); err != nil || len(items) != 0 {
		t.Fatal("confirmed item still pending", items, err)
	}
	if h.writes.Load()-beforeCleanup != 1 {
		t.Fatal("directory replay duplicated the remote removal")
	}
	checkDirectoryTuples(nil)
	readerOptions := provisioning.DirectoryReaderOptions{Issuer: target.Issuer, OrganizationID: "org-a", Token: "viewer", TransportProfile: "loopback"}
	prepare, err := postgres.NewDirectoryReactivation(db, "ledger", environment, readerOptions)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := prepare(ctx, target.Subject, revision); err != nil {
		t.Fatal("prepare reactivation", err)
	}
	release, err := postgres.NewDirectoryReactivationRelease(db, "ledger", environment, readerOptions)
	if err != nil {
		t.Fatal(err)
	}
	approved := []postgres.DirectoryReactivationEnrollment{{WorkspaceID: workspaceID, RuleID: enrollment.RuleID}}
	if err := release(ctx, target.Subject, revision, approved); !errors.Is(err, heimdall.ErrConflict) {
		t.Fatal("release before enrollment", err)
	}
	enrollment.ReactivationRevision = revision
	restored, err := enroll(ctx, client, actor, enrollment)
	if err != nil || restored.Status != "confirmed" || restored.OperationID == granted.OperationID {
		t.Fatal("new reactivation enrollment", restored, err)
	}
	checkDirectoryTuples(enrollment.Roles)
	if err := release(ctx, target.Subject, revision, nil); !errors.Is(err, heimdall.ErrConflict) {
		t.Fatal("release with incomplete approval set", err)
	}
	if denied, err := h.options.Storage.Identity.Check(ctx, target); err != nil || !denied {
		t.Fatal("identity denial missing before release", denied, err)
	}
	for range 2 {
		if err := release(ctx, target.Subject, revision, approved); err != nil {
			t.Fatal("release", err)
		}
	}
	if denied, err := h.options.Storage.Identity.Check(ctx, target); err != nil || denied {
		t.Fatal("identity denial remained after release", denied, err)
	}
	if err := h.options.Storage.Identity.Invalidate(ctx, heimdall.IdentityNegative{
		Identity: target, Context: "bearer", TokenDigest: strings.Repeat("0", 64), Reason: "identity_inactive",
	}); err != nil {
		t.Fatal(err)
	}
	if err := release(ctx, target.Subject, revision, approved); !errors.Is(err, heimdall.ErrConflict) {
		t.Fatal("release replay accepted newer denial", err)
	}
	testManagedMembershipImport(t, h, db, admin, workspaceID, active[0], recoveryKey, client)
}

func testManagedMembershipImport(t *testing.T, h *runtimeHarness, db, admin *sql.DB, workspaceID, otherWorkspace, recoveryKey string, original *heimdall.Client) {
	t.Helper()
	ctx := context.Background()
	f := h.importFixture
	operatorToken, targetToken := h.issue(f.Operator), h.issue(f.Target)
	base, err := original.Tokens().Verify(ctx, h.token)
	if err != nil {
		t.Fatal(err)
	}
	operator := heimdall.Identity{Issuer: base.Identity().Issuer, Subject: f.Operator}
	input := heimdall.MembershipImportInput{
		Target: heimdall.Identity{Issuer: operator.Issuer, Subject: f.Target},
		Roles:  f.InitialRoles, IdempotencyKey: "import-first",
	}
	var permitted atomic.Bool
	permitted.Store(true)
	h.options.AuthorizeMembershipImport = func(_ context.Context, scope heimdall.MembershipImportScope) (bool, error) {
		return permitted.Load() && scope.Actor == operator && scope.ProductID == "ledger" &&
			scope.Environment == h.options.Storage.Environment &&
			(scope.WorkspaceID == workspaceID || scope.WorkspaceID == f.MissingWorkspace), nil
	}
	h.options.AuthorizeWorkspaceLifecycle = func(context.Context, *heimdall.Principal, string, string) (bool, error) {
		return true, nil
	}
	client, err := heimdall.New(ctx, h.config, h.manifest, h.options)
	if err != nil {
		t.Fatal(err)
	}
	owner, err := client.Tokens().Verify(ctx, h.token)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := client.Tokens().Verify(ctx, operatorToken); !errors.Is(err, heimdall.ErrUnauthenticated) {
		t.Fatal("operator usable as product user", err)
	}
	tenant := client.Tenant(workspaceID)
	members := tenant.Memberships()
	verifyError := func(api *heimdall.Memberships, credential string, in heimdall.MembershipImportInput, want error) {
		t.Helper()
		if _, err := api.ImportMember(ctx, credential, in); !errors.Is(err, want) {
			t.Fatalf("import error = %v, want %v", err, want)
		}
	}
	verifyError(original.Tenant(workspaceID).Memberships(), operatorToken, input, heimdall.ErrForbidden)
	verifyError(members, h.token, input, heimdall.ErrForbidden)
	verifyError(members, "key", input, heimdall.ErrUnauthenticated)
	verifyError(client.Tenant(f.MissingWorkspace).Memberships(), operatorToken, input, heimdall.ErrForbidden)
	verifyError(client.Tenant(otherWorkspace).Memberships(), operatorToken, input, heimdall.ErrForbidden)
	ownerRole := input
	ownerRole.Roles = []string{"owner"}
	verifyError(members, operatorToken, ownerRole, heimdall.ErrInvalidArgument)
	wrongIssuer := input
	wrongIssuer.Target.Issuer = "https://other.invalid"
	verifyError(members, operatorToken, wrongIssuer, heimdall.ErrInvalidArgument)
	ownerTarget := input
	ownerTarget.Target = owner.Identity()
	verifyError(members, operatorToken, ownerTarget, heimdall.ErrForbidden)
	before := h.writes.Load()
	first, err := members.ImportMember(ctx, operatorToken, input)
	if err != nil || first.Status != "confirmed" {
		t.Fatal("initial import", first, err)
	}
	if again, err := members.ImportMember(ctx, operatorToken, input); err != nil || first != again || h.writes.Load()-before != 1 {
		t.Fatal("idempotent import", again, err)
	}
	events, err := admin.Query(`
		SELECT event->>'payload' FROM heimdall.audit_events
		WHERE environment=$1 AND strpos(convert_from(decode(translate(event->>'payload','-_','+/') ||
		  repeat('=',(4-length(event->>'payload')%4)%4),'base64'),'UTF8'),$2)>0`,
		h.options.Storage.Environment, first.OperationID)
	if err != nil {
		t.Fatal(err)
	}
	defer events.Close()
	intentCount := 0
	for events.Next() {
		var payload string
		if err := events.Scan(&payload); err != nil {
			t.Fatal(err)
		}
		var event struct {
			EventType, Action, OperationID string
			Actor                          heimdall.Identity
		}
		raw, err := base64.RawURLEncoding.DecodeString(payload)
		if err != nil || json.Unmarshal(raw, &event) != nil {
			t.Fatal("invalid audit event", err)
		}
		if event.EventType == "heimdall.membership.intent" {
			if event.Action != "membership.import" || event.OperationID != first.OperationID || event.Actor != operator {
				t.Fatal("wrong import intent audit", event)
			}
			intentCount++
		}
	}
	if err := events.Err(); err != nil || intentCount != 1 {
		t.Fatal("import intent audit count", intentCount, err)
	}
	importedPrincipal, err := client.Tokens().Verify(ctx, targetToken)
	if err != nil {
		t.Fatal(err)
	}
	can := func(permission string, want bool) {
		t.Helper()
		if os.Getenv("HEIMDALL_TEST_PINNED_OPENFGA") != "" {
			if got, err := tenant.Can(ctx, importedPrincipal, permission); err != nil || got != want {
				t.Fatal(permission, got, want, err)
			}
		}
	}
	can(f.AllowedPermission, true)
	can(f.DeniedPermission, false)
	permitted.Store(false)
	verifyError(members, operatorToken, input, heimdall.ErrForbidden)
	permitted.Store(true)
	changed := input
	changed.Roles = f.ReplacementRoles
	verifyError(members, operatorToken, changed, heimdall.ErrConflict)
	changed.IdempotencyKey = "import-next"
	if result, err := members.ImportMember(ctx, operatorToken, changed); err != nil || result.Status != "confirmed" {
		t.Fatal("role replacement", result, err)
	}
	if again, err := members.ImportMember(ctx, operatorToken, input); err != nil || again != first {
		t.Fatal("historical replay", again, err)
	}
	before = h.writes.Load()
	changed.IdempotencyKey = "import-noop"
	if result, err := members.ImportMember(ctx, operatorToken, changed); err != nil || result.Status != "confirmed" || h.writes.Load() != before {
		t.Fatal("no-op writes", result, err)
	}
	can(f.DeniedPermission, true)
	last := input
	last.IdempotencyKey, last.Roles = "import-final", []string{}
	if err := tenant.Suspend(ctx, owner); err != nil {
		t.Fatal(err)
	}
	verifyError(members, operatorToken, last, heimdall.ErrForbidden)
	if err := tenant.Resume(ctx, owner); err != nil {
		t.Fatal(err)
	}
	h.providerFault.Store(f.WriteFault)
	pending, err := members.ImportMember(ctx, operatorToken, last)
	if err != nil || pending.Status != "pending" || pending.Reason != "recovery_required" {
		t.Fatal("import fault", pending, err)
	}
	if again, err := members.ImportMember(ctx, operatorToken, last); err != nil || again != pending {
		t.Fatal("uncertain replay", again, err)
	}
	if allowed, err := h.options.Storage.Managed.Allows(ctx, workspaceID); err != nil || allowed {
		t.Fatal("workspace gate", err)
	}
	h.providerFault.Store("none")
	var generation int64
	if err := admin.QueryRow("SELECT generation FROM heimdall_managed.operations WHERE operation_id=$1", pending.OperationID).Scan(&generation); err != nil {
		t.Fatal(err)
	}
	repaired, err := provisioning.RecoverMembership(ctx, db, h.config, h.manifest, provisioning.WorkspaceRecoveryOptions{
		OperationID: pending.OperationID, ExpectedGeneration: generation, PolicyVersion: "p1",
		InitiatingIssuer: operator.Issuer, InitiatingSubject: operator.Subject, RecoveryToken: recoveryKey, AuditSinks: []string{"siem"},
		VerifyQuiescence: func(context.Context, provisioning.WorkspaceRecoveryScope) (provisioning.WorkspaceRecoveryEvidence, error) {
			return provisioning.WorkspaceRecoveryEvidence{OperatorID: "repair-operator", EvidenceID: "import-drain"}, nil
		},
	})
	if err != nil || repaired.Status != "confirmed" {
		t.Fatal("recovery", repaired, err)
	}
	if again, err := members.ImportMember(ctx, operatorToken, last); err != nil || again.Status != "confirmed" || again.OperationID != pending.OperationID {
		t.Fatal("recovered replay", again, err)
	}
	can(f.AllowedPermission, false)
	if _, err := members.GrantOwner(ctx, owner, heimdall.MembershipInput{Target: input.Target, IdempotencyKey: "off"}); !errors.Is(err, heimdall.ErrForbidden) {
		t.Fatal("ownership changes must be opt-in", err)
	}
	if os.Getenv("HEIMDALL_TEST_PINNED_OPENFGA") != "" {
		testMultipleOwners(t, h, db, admin, operatorToken, targetToken, input.Target, recoveryKey)
		testWorkspaceRetirement(t, h, db, admin, targetToken, input.Target, recoveryKey)
	}
}

func testMultipleOwners(t *testing.T, h *runtimeHarness, db, admin *sql.DB, operatorToken, targetToken string, target heimdall.Identity, recoveryKey string) {
	t.Helper()
	ctx := context.Background()
	var fixture struct{ BaseRole, TestedPermission, GrantFault string }
	raw, err := os.ReadFile("../../contracts/fixtures/multiple-owners.json")
	if err != nil || json.Unmarshal(raw, &fixture) != nil {
		t.Fatal("multiple owners fixture", err)
	}
	var manifest map[string]any
	if err = json.Unmarshal(h.manifest, &manifest); err != nil {
		t.Fatal(err)
	}
	manifest["multipleOwners"] = true
	rawManifest, err := json.Marshal(manifest)
	if err != nil {
		t.Fatal(err)
	}
	options := h.options
	var allowedWorkspace string
	options.AuthorizeWorkspaceCreation = func(context.Context, *heimdall.Principal, string) (bool, error) { return true, nil }
	options.AuthorizeOwnerImport = func(_ context.Context, scope heimdall.MembershipImportScope) (bool, error) {
		return scope.WorkspaceID == allowedWorkspace && scope.Actor.Subject == h.importFixture.Operator &&
			slices.Equal(scope.Roles, []string{manifest["ownerRole"].(string)}), nil
	}
	runtime, err := heimdall.New(ctx, h.config, rawManifest, options)
	if err != nil {
		t.Fatal(err)
	}
	owner, err := runtime.Tokens().Verify(ctx, h.token)
	if err != nil {
		t.Fatal(err)
	}
	member, err := runtime.Tokens().Verify(ctx, targetToken)
	if err != nil {
		t.Fatal(err)
	}
	created, err := runtime.Onboarding().Create(ctx, owner, heimdall.WorkspaceCreateInput{Name: "Multiple owners", IdempotencyKey: "multi-owner"})
	if err != nil || created.Status != "active" {
		t.Fatal("workspace", created, err)
	}
	tenant := runtime.Tenant(created.WorkspaceID)
	members := tenant.Memberships()
	input := func(identity heimdall.Identity, key string) heimdall.MembershipInput {
		return heimdall.MembershipInput{Target: identity, IdempotencyKey: key}
	}
	can := func(actor *heimdall.Principal, want bool) {
		t.Helper()
		got, err := tenant.Can(ctx, actor, fixture.TestedPermission)
		if err != nil || got != want {
			t.Fatal("owner permission", got, want, err)
		}
	}
	if _, err := members.Add(ctx, owner, heimdall.MembershipRolesInput{MembershipInput: input(target, "admin"), Roles: []string{fixture.BaseRole}}); err != nil {
		t.Fatal(err)
	}
	can(member, false)
	if _, err := members.GrantOwner(ctx, member, input(target, "self-grant")); !errors.Is(err, heimdall.ErrForbidden) {
		t.Fatal("admin grant", err)
	}
	if _, err := members.RevokeOwner(ctx, member, input(owner.Identity(), "demote")); !errors.Is(err, heimdall.ErrForbidden) {
		t.Fatal("admin revoke", err)
	}
	if _, err := members.RemoveOwner(ctx, owner, input(owner.Identity(), "last")); !errors.Is(err, heimdall.ErrConflict) {
		t.Fatal("last owner", err)
	}
	grant := input(target, "grant")
	h.providerFault.Store(fixture.GrantFault)
	pending, err := members.GrantOwner(ctx, owner, grant)
	if err != nil || pending.Reason != "recovery_required" {
		t.Fatal("uncertain grant", pending, err)
	}
	if again, err := members.GrantOwner(ctx, owner, grant); err != nil || again != pending {
		t.Fatal("uncertain replay", again, err)
	}
	can(owner, false)
	h.providerFault.Store("none")
	var generation int64
	if err := admin.QueryRow("SELECT generation FROM heimdall_managed.operations WHERE operation_id=$1", pending.OperationID).Scan(&generation); err != nil {
		t.Fatal(err)
	}
	optionsRecovery := provisioning.WorkspaceRecoveryOptions{
		OperationID: pending.OperationID, ExpectedGeneration: generation, PolicyVersion: "p1",
		InitiatingIssuer: owner.Identity().Issuer, InitiatingSubject: owner.Identity().Subject,
		RecoveryToken: recoveryKey, AuditSinks: []string{"siem"},
		VerifyQuiescence: func(context.Context, provisioning.WorkspaceRecoveryScope) (provisioning.WorkspaceRecoveryEvidence, error) {
			return provisioning.WorkspaceRecoveryEvidence{}, nil
		},
	}
	if _, err := provisioning.RecoverMembership(ctx, db, h.config, rawManifest, optionsRecovery); !errors.Is(err, heimdall.ErrForbidden) {
		t.Fatal("unproven recovery", err)
	}
	optionsRecovery.VerifyQuiescence = func(_ context.Context, scope provisioning.WorkspaceRecoveryScope) (provisioning.WorkspaceRecoveryEvidence, error) {
		if scope.Kind != "grant_owner" {
			return provisioning.WorkspaceRecoveryEvidence{}, heimdall.ErrForbidden
		}
		return provisioning.WorkspaceRecoveryEvidence{OperatorID: "operator", EvidenceID: "owner-drain"}, nil
	}
	recovered, err := provisioning.RecoverMembership(ctx, db, h.config, rawManifest, optionsRecovery)
	if err != nil || recovered.Status != "confirmed" {
		t.Fatal("repair", recovered, err)
	}
	can(owner, true)
	can(member, true)
	if result, err := members.RevokeOwner(ctx, owner, input(target, "revoke")); err != nil || result.Status != "confirmed" {
		t.Fatal("revoke", result, err)
	}
	if again, err := members.GrantOwner(ctx, owner, grant); err != nil || again.OperationID != recovered.OperationID || again.Status != "confirmed" {
		t.Fatal("historical replay", again, err)
	}
	can(member, false)
	if _, err := members.Remove(ctx, owner, input(target, "clean-backfill-target")); err != nil {
		t.Fatal("remove previous membership", err)
	}
	seed := input(target, "owner-import")
	if _, err := members.ImportOwner(ctx, operatorToken, seed); !errors.Is(err, heimdall.ErrForbidden) {
		t.Fatal("owner import without grant", err)
	}
	allowedWorkspace = created.WorkspaceID
	imported, err := members.ImportOwner(ctx, operatorToken, seed)
	if err != nil || imported.Status != "confirmed" {
		t.Fatal("owner import", imported, err)
	}
	if again, err := members.ImportOwner(ctx, operatorToken, seed); err != nil || again != imported {
		t.Fatal("owner import replay", again, err)
	}
	if transferred, err := members.TransferOwnership(ctx, owner, input(target, "transfer-to-owner")); err != nil || transferred.Status != "confirmed" {
		t.Fatal("transfer to existing owner", transferred, err)
	}
	can(owner, false)
	can(member, true)
	if _, err := members.RevokeOwner(ctx, member, input(target, "last-revoke")); !errors.Is(err, heimdall.ErrConflict) {
		t.Fatal("last revoke", err)
	}
	if _, err := members.GrantOwner(ctx, member, input(owner.Identity(), "restore-owner")); err != nil {
		t.Fatal("grant ownership back", err)
	}
	results := make(chan error, 2)
	go func() {
		_, err := members.RemoveOwner(ctx, owner, input(owner.Identity(), "owner-leave"))
		results <- err
	}()
	go func() {
		_, err := members.RemoveOwner(ctx, member, input(target, "member-leave"))
		results <- err
	}()
	first, second := <-results, <-results
	if (first == nil) == (second == nil) {
		t.Fatal("expected one departure", first, second)
	}
	left, err := tenant.Can(ctx, owner, fixture.TestedPermission)
	if err != nil {
		t.Fatal(err)
	}
	can(member, !left)
}

func testWorkspaceRetirement(t *testing.T, h *runtimeHarness, db, admin *sql.DB, targetToken string, target heimdall.Identity, recoveryKey string) {
	t.Helper()
	ctx := context.Background()
	var f struct {
		ExtraMembers, BatchSize       int
		MemberRole, Permission, Fault string
	}
	raw, err := os.ReadFile("../../contracts/fixtures/workspace-retirement.json")
	if err != nil || json.Unmarshal(raw, &f) != nil {
		t.Fatal("retirement fixture", err)
	}
	var pinned struct {
		Go struct{ URL, StoreID, ModelID string }
	}
	if err := json.Unmarshal([]byte(os.Getenv("HEIMDALL_TEST_PINNED_OPENFGA")), &pinned); err != nil {
		t.Fatal(err)
	}
	options := h.options
	var approved atomic.Bool
	options.AuthorizeWorkspaceRetirement = func(context.Context, *heimdall.Principal, string) (bool, error) {
		return approved.Load(), nil
	}
	options.AuthorizeWorkspaceCreation = func(context.Context, *heimdall.Principal, string) (bool, error) { return true, nil }
	runtime, err := heimdall.New(ctx, h.config, h.manifest, options)
	if err != nil {
		t.Fatal(err)
	}
	actor, err := runtime.Tokens().Verify(ctx, h.token)
	if err != nil {
		t.Fatal(err)
	}
	member, err := runtime.Tokens().Verify(ctx, targetToken)
	if err != nil {
		t.Fatal(err)
	}
	create := heimdall.WorkspaceCreateInput{Name: "Retirement", IdempotencyKey: "retire-workspace-create"}
	created, err := runtime.Onboarding().Create(ctx, actor, create)
	if err != nil || created.Status != "active" {
		t.Fatal("workspace", created, err)
	}
	other, err := runtime.Onboarding().Create(ctx, actor, heimdall.WorkspaceCreateInput{Name: "Neighbor", IdempotencyKey: "retirement-neighbor"})
	if err != nil || other.Status != "active" {
		t.Fatal("neighbor", other, err)
	}
	tenant := runtime.Tenant(created.WorkspaceID)
	members := tenant.Memberships()
	input := heimdall.WorkspaceRetirementInput{IdempotencyKey: "retire"}
	if _, err := members.Add(ctx, actor, heimdall.MembershipRolesInput{
		MembershipInput: heimdall.MembershipInput{Target: target, IdempotencyKey: "member"},
		Roles:           []string{f.MemberRole},
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := tenant.Retire(ctx, actor, input); !errors.Is(err, heimdall.ErrForbidden) {
		t.Fatal("retirement without approval", err)
	}
	approved.Store(true)
	if _, err := tenant.Retire(ctx, member, input); !errors.Is(err, heimdall.ErrForbidden) {
		t.Fatal("non-owner retirement", err)
	}
	fgaHTTP := &http.Client{Timeout: 10 * time.Second}
	provider := func(path string, body any, result any) {
		t.Helper()
		raw, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		req, err := http.NewRequestWithContext(ctx, "POST", pinned.Go.URL+"/stores/"+pinned.Go.StoreID+path, bytes.NewReader(raw))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("authorization", "Bearer "+recoveryKey)
		req.Header.Set("content-type", "application/json")
		resp, err := fgaHTTP.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != 200 || json.NewDecoder(resp.Body).Decode(result) != nil {
			t.Fatal("provider response", path, resp.StatusCode)
		}
	}
	object := "workspace:" + created.WorkspaceID
	var keys []map[string]string
	for i := range f.ExtraMembers {
		user, err := contract.EncodeIdentity(target.Issuer, "retirement-probe-"+strconv.Itoa(i))
		if err != nil {
			t.Fatal(err)
		}
		keys = append(keys, map[string]string{"user": user, "object": object, "relation": "member"})
	}
	var write any
	provider("/write", map[string]any{"authorization_model_id": pinned.Go.ModelID, "writes": map[string]any{"tuple_keys": keys}}, &write)
	count := func() int {
		var page struct{ Tuples []json.RawMessage }
		provider("/read", map[string]any{"tuple_key": map[string]string{"object": object}, "consistency": "HIGHER_CONSISTENCY", "page_size": 100}, &page)
		return len(page.Tuples)
	}
	total := count()
	if total <= 2*f.BatchSize {
		t.Fatal("expected multiple pages", total)
	}
	if err := tenant.Suspend(ctx, actor); err != nil {
		t.Fatal(err)
	}
	before := h.writes.Load()
	h.providerFault.Store(f.Fault)
	pending, err := tenant.Retire(ctx, actor, input)
	if err != nil || pending.Status != "pending" || pending.Reason != "recovery_required" {
		t.Fatal("partial retirement", pending, err)
	}
	if again, err := tenant.Retire(ctx, actor, input); err != nil || again != pending || h.writes.Load()-before != 1 || count() != total-f.BatchSize {
		t.Fatal("retirement replay or partial purge", again, err)
	}
	if err := tenant.Resume(ctx, actor); !errors.Is(err, heimdall.ErrConflict) {
		t.Fatal("resume during uncertain retirement", err)
	}
	if _, err := members.Remove(ctx, actor, heimdall.MembershipInput{Target: target, IdempotencyKey: "while-retiring"}); !errors.Is(err, heimdall.ErrForbidden) {
		t.Fatal("membership change during retirement", err)
	}
	if allowed, err := tenant.Can(ctx, actor, f.Permission); err != nil || allowed {
		t.Fatal("access during retirement", allowed, err)
	}
	if allowed, err := runtime.Tenant(other.WorkspaceID).Can(ctx, actor, f.Permission); err != nil || !allowed {
		t.Fatal("neighboring workspace affected", allowed, err)
	}
	h.providerFault.Store("none")
	var generation int64
	if err := admin.QueryRow("SELECT generation FROM heimdall_managed.operations WHERE operation_id=$1", pending.OperationID).Scan(&generation); err != nil {
		t.Fatal(err)
	}
	repair := provisioning.WorkspaceRecoveryOptions{
		OperationID: pending.OperationID, ExpectedGeneration: generation, PolicyVersion: "p1",
		InitiatingIssuer: actor.Identity().Issuer, InitiatingSubject: actor.Identity().Subject,
		RecoveryToken: recoveryKey, AuditSinks: []string{"siem"},
		VerifyQuiescence: func(context.Context, provisioning.WorkspaceRecoveryScope) (provisioning.WorkspaceRecoveryEvidence, error) {
			return provisioning.WorkspaceRecoveryEvidence{}, nil
		},
	}
	if _, err := provisioning.RecoverWorkspaceRetirement(ctx, db, h.config, h.manifest, repair); !errors.Is(err, heimdall.ErrForbidden) {
		t.Fatal("recovery without proof", err)
	}
	repair.VerifyQuiescence = func(_ context.Context, scope provisioning.WorkspaceRecoveryScope) (provisioning.WorkspaceRecoveryEvidence, error) {
		if scope.Kind != "retire_workspace" || scope.WorkspaceID != created.WorkspaceID {
			return provisioning.WorkspaceRecoveryEvidence{}, heimdall.ErrForbidden
		}
		return provisioning.WorkspaceRecoveryEvidence{OperatorID: "operator", EvidenceID: "retirement-drain"}, nil
	}
	retired, err := provisioning.RecoverWorkspaceRetirement(ctx, db, h.config, h.manifest, repair)
	if err != nil || retired.Status != "retired" || retired.OperationID != pending.OperationID || retired.WorkspaceID != created.WorkspaceID {
		t.Fatal("retirement recovery", retired, err)
	}
	if again, err := tenant.Retire(ctx, actor, input); err != nil || again.Status != "retired" || again.OperationID != retired.OperationID || count() != 0 || h.writes.Load()-before != int64((total+f.BatchSize-1)/f.BatchSize) {
		t.Fatal("completed replay or purge", again, err)
	}
	var lifecycle string
	var blocked bool
	var candidates int
	err = admin.QueryRow(`SELECT lifecycle, mutation_blocked,
		(SELECT count(*) FROM heimdall_managed.membership_candidates c WHERE
		  (c.product_id,c.environment,c.workspace_id)=(w.product_id,w.environment,w.workspace_id))
		FROM heimdall_managed.workspaces w WHERE product_id='ledger' AND environment=$1 AND workspace_id=$2`,
		h.options.Storage.Environment, created.WorkspaceID).Scan(&lifecycle, &blocked, &candidates)
	if err != nil || lifecycle != "tombstoned" || blocked || candidates != 0 {
		t.Fatal("tombstone or candidate cleanup", lifecycle, blocked, candidates, err)
	}
	rows, err := admin.Query(`SELECT event->>'payload' FROM heimdall.audit_events
		WHERE product_id='ledger' AND environment=$1 AND strpos(convert_from(decode(translate(event->>'payload','-_','+/') ||
		  repeat('=',(4-length(event->>'payload')%4)%4),'base64'),'UTF8'),$2)>0`,
		h.options.Storage.Environment, retired.OperationID)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var audit []string
	for rows.Next() {
		var payload string
		if err := rows.Scan(&payload); err != nil {
			t.Fatal(err)
		}
		eventBytes, err := base64.RawURLEncoding.DecodeString(payload)
		var event struct{ EventType, Outcome, OperationID string }
		if err != nil || json.Unmarshal(eventBytes, &event) != nil {
			t.Fatal("retirement audit envelope", err)
		}
		if event.OperationID == retired.OperationID {
			audit = append(audit, event.EventType+":"+event.Outcome)
		}
	}
	slices.Sort(audit)
	if err := rows.Err(); err != nil || !slices.Equal(audit, []string{
		"heimdall.recovery.completed:succeeded",
		"heimdall.workspace.retirement.attempt:attempted",
		"heimdall.workspace.retirement.completed:outcome_unknown",
		"heimdall.workspace.retirement.completed:succeeded",
		"heimdall.workspace.retirement.completed:succeeded",
		"heimdall.workspace.retirement.intent:requested",
	}) {
		t.Fatal("retirement audit trail", audit, err)
	}
	discovery, err := runtime.NewWorkspaceDiscovery(heimdall.DiscoveryOptions{ActiveKeyID: "cursor", Keys: map[string][]byte{"cursor": make([]byte, 32)}})
	if err != nil {
		t.Fatal(err)
	}
	page, err := discovery.List(ctx, actor, heimdall.WorkspaceListOptions{})
	if err != nil || slices.ContainsFunc(page.Items, func(item heimdall.Workspace) bool { return item.ID == created.WorkspaceID }) {
		t.Fatal("retired workspace in discovery", err)
	}
	if err := tenant.Resume(ctx, actor); !errors.Is(err, heimdall.ErrConflict) {
		t.Fatal("resumed tombstone", err)
	}
	if _, err := tenant.Retire(ctx, actor, heimdall.WorkspaceRetirementInput{IdempotencyKey: "new-key"}); !errors.Is(err, heimdall.ErrForbidden) {
		t.Fatal("new operation on tombstone", err)
	}
	if again, err := runtime.Onboarding().Create(ctx, actor, create); err != nil || again != created {
		t.Fatal("historical create receipt", again, err)
	}
	if allowed, err := tenant.Can(ctx, actor, f.Permission); err != nil || allowed {
		t.Fatal("retired workspace accessed", allowed, err)
	}
	if _, err := admin.Exec(`INSERT INTO heimdall_managed.workspaces
			(product_id,environment,workspace_id,name,lifecycle,mutation_blocked,created_at,updated_at)
			VALUES ('ledger',$1,$2,'reuse','active',false,0,0)`, h.options.Storage.Environment, created.WorkspaceID); err == nil {
		t.Fatal("reused retired workspace ID")
	}
}
