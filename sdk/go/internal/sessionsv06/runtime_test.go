package sessionsv06

import (
	"bytes"
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"testing"
	"time"

	_ "github.com/lib/pq"
	"github.com/techsavvyash/heimdall/sdk/go/internal/binding"
	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

type fixtureFile struct {
	Deployment  Deployment
	Clients     map[string]ClientLimits
	Workspace   WorkspacePolicy
	PolicyCases []struct {
		Name             string
		Rule             *WorkspaceRule
		ExpectedRevision int64
		Error            string
	}
}

func fixture(t *testing.T) fixtureFile {
	t.Helper()
	raw, err := os.ReadFile("../../../../contracts/fixtures/sessions/runtime-v1.json")
	if err != nil {
		t.Fatal(err)
	}
	var result fixtureFile
	if err := json.Unmarshal(raw, &result); err != nil {
		t.Fatal(err)
	}
	return result
}

func TestWorkspaceRules(t *testing.T) {
	fixture := fixture(t)
	for _, item := range fixture.PolicyCases {
		t.Run(item.Name, func(t *testing.T) {
			policy := fixture.Workspace
			policy.Resolve = func(context.Context, binding.Scope, string) (*WorkspaceRule, error) {
				return item.Rule, nil
			}
			rule, err := resolveWorkspace(t.Context(), &policy, binding.Scope{}, "north")
			if item.Error != "" {
				requireCode(t, err, contract.Code(item.Error))
				return
			}
			if err != nil || rule.Revision != item.ExpectedRevision {
				t.Fatalf("expected resolved revision %d, got %v", item.ExpectedRevision, err)
			}
		})
	}
}

func requireCode(t *testing.T, err error, code contract.Code) {
	t.Helper()
	if !errors.Is(err, contract.NewError(code, "")) {
		t.Fatalf("expected %s, got %v", code, err)
	}
}

func TestPostgresSessionAdmissionAndCutoffs(t *testing.T) {
	dsn := os.Getenv("HEIMDALL_SESSION_TEST_DB")
	if dsn == "" {
		t.Skip("HEIMDALL_SESSION_TEST_DB is not set")
	}
	db, err := sql.Open("postgres", dsn)
	if err != nil {
		t.Fatal("database unavailable")
	}
	t.Cleanup(func() { db.Close() })
	f := fixture(t)
	f.Deployment.Environment = "go-" + randomLabel()
	cipher, err := contract.NewRecordCipher("initial", map[string][]byte{"initial": bytes.Repeat([]byte{23}, 32)})
	if err != nil {
		t.Fatal(err)
	}
	issuedTokens := make(map[string]LiveAccess)
	north := WorkspaceRule{Revision: 1, AuthenticationAgeMs: 300000}
	f.Workspace.Resolve = func(_ context.Context, _ binding.Scope, ws string) (*WorkspaceRule, error) {
		if ws == "north" {
			return &north, nil
		}
		return nil, nil
	}
	runtime, err := New(db, f.Deployment, Options{
		Clients: f.Clients, Workspace: &f.Workspace, Cipher: cipher,
		VerifyAccess: func(_ context.Context, _ binding.Scope, token string) (LiveAccess, error) {
			return issuedTokens[token], nil
		},
		ExchangeRefresh: func(_ context.Context, scope binding.Scope, previous string, _ CaptureRefresh) (RefreshedTokens, error) {
			proof := newEvidence(scope, binding.RefreshExchange)
			proof.ProofID = digest(previous)
			token := randomLabel()
			issuedTokens[token] = liveFor(proof)
			return RefreshedTokens{Evidence: proof, Tokens: ProviderTokens{AccessToken: token, RefreshToken: randomLabel()}}, nil
		},
		AuthorizeManagement: func(_ context.Context, _ Deployment, who Actor, _ ManagementRequest) (bool, error) {
			return who.Principal == "operator", nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	start := func(clientID, flow string) (binding.IssuedFamily, error) {
		if flow == "" {
			started, err := runtime.Begin(ctx, clientID, nil)
			if err != nil {
				return binding.IssuedFamily{}, err
			}
			flow = started.Flow
		}
		decoded, err := base64.RawURLEncoding.DecodeString(flow)
		if err != nil {
			return binding.IssuedFamily{}, err
		}
		scope, _ := runtime.scope(clientID)
		proof := newEvidence(scope, binding.AuthorizationCode)
		proof.FlowDigest = digest(string(decoded))
		token := randomLabel()
		issuedTokens[token] = liveFor(proof)
		return runtime.Issue(ctx, clientID, Issue{
			Flow: flow, Evidence: proof, Tokens: ProviderTokens{AccessToken: token, RefreshToken: randomLabel()},
			AuthenticatedAt: time.Now().UnixMilli() - 2000, WorkspaceID: "north", DeviceLabel: "Phone",
		})
	}
	mobile, err := start("mobile", "")
	if err != nil {
		t.Fatal(err)
	}
	web, err := start("web", "")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := runtime.Refresh(ctx, "mobile", Use{Handle: mobile.Handle, Activity: true}); err != nil {
		t.Fatal(err)
	}
	north = WorkspaceRule{Revision: 2, AuthenticationAgeMs: 1000}
	_, err = runtime.Check(ctx, "mobile", Use{Handle: mobile.Handle, WorkspaceID: "north"})
	var reauth ReauthenticationRequired
	if !errors.As(err, &reauth) {
		t.Fatalf("expected workspace reauthentication, got %v", err)
	}
	north = WorkspaceRule{Revision: 3, AuthenticationAgeMs: 300000}
	_, err = runtime.Check(ctx, "mobile", Use{Handle: mobile.Handle, WorkspaceID: "north"})
	if !errors.As(err, &reauth) {
		t.Fatalf("expired workspace authentication revived, got %v", err)
	}
	if _, err := runtime.Use(ctx, "mobile", Use{Handle: mobile.Handle, WorkspaceID: "south"}); err != nil {
		t.Fatal(err)
	}
	operator := Actor{Principal: "operator"}
	pending, err := runtime.Begin(ctx, "mobile", nil)
	if err != nil {
		t.Fatal(err)
	}
	receipt, err := runtime.RevokeByClient(ctx, operator, "mobile", "drop")
	if err != nil {
		t.Fatal(err)
	}
	_, err = start("mobile", pending.Flow)
	requireCode(t, err, contract.Unauthenticated)
	_, err = runtime.Use(ctx, "mobile", Use{Handle: mobile.Handle})
	requireCode(t, err, contract.Unauthenticated)
	if _, err := runtime.Use(ctx, "web", Use{Handle: web.Handle}); err != nil {
		t.Fatal(err)
	}
	fresh, err := start("mobile", "")
	if err != nil {
		t.Fatal(err)
	}
	replay, err := runtime.RevokeByClient(ctx, operator, "mobile", "drop")
	if err != nil || !replay.Replayed || replay.Revision != receipt.Revision {
		t.Fatal("cutoff replay did not return the original receipt")
	}
	if _, err := runtime.Check(ctx, "mobile", Use{Handle: fresh.Handle}); err != nil {
		t.Fatal(err)
	}
}

func randomLabel() string {
	var raw [16]byte
	rand.Read(raw[:])
	return hex.EncodeToString(raw[:])
}

func newEvidence(scope binding.Scope, source binding.EvidenceSource) binding.Evidence {
	return binding.Evidence{
		Kind: binding.HumanEvidence, Issuer: scope.Issuer, Subject: "mira", Audience: []string{scope.Audience},
		ClientID: scope.ClientID, Active: true, ExpiresAt: time.Now().UnixMilli() + 300000,
		Source: source, ProofID: digest(randomLabel()),
	}
}

func liveFor(proof binding.Evidence) LiveAccess {
	return LiveAccess{
		Issuer: proof.Issuer, Subject: proof.Subject, ClientID: proof.ClientID, Audience: proof.Audience,
		Active: proof.Active, ExpiresAt: proof.ExpiresAt,
	}
}
