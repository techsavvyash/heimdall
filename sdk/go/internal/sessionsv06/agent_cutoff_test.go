package sessionsv06

import (
	"bytes"
	"context"
	"database/sql"
	"os"
	"testing"
	"time"

	"github.com/techsavvyash/heimdall/sdk/go/internal/binding"
	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

const agentClient = "agent-tool"
const siblingAgentClient = "other-tool"

func agentCutoffOptions(t *testing.T, clients []string) Options {
	t.Helper()
	cipher, err := contract.NewRecordCipher("test", map[string][]byte{"test": bytes.Repeat([]byte{23}, 32)})
	if err != nil {
		t.Fatal(err)
	}
	return Options{
		AgentClients: clients, Cipher: cipher,
		AuthorizeManagement: func(_ context.Context, _ Deployment, actor Actor, _ ManagementRequest) (bool, error) {
			return actor.Principal == "operator", nil
		},
		VerifyAccess: func(context.Context, binding.Scope, string) (LiveAccess, error) {
			return LiveAccess{}, contract.ErrUnauthenticated
		},
		ExchangeRefresh: func(context.Context, binding.Scope, string, CaptureRefresh) (RefreshedTokens, error) {
			return RefreshedTokens{}, contract.ErrUnauthenticated
		},
	}
}

func TestAgentClientOnlySelectsClientCutoff(t *testing.T) {
	db, err := sql.Open("postgres", "host=/nonexistent/heimdall-test")
	if err != nil {
		t.Fatal("prepare database pool")
	}
	defer db.Close()
	scope := fixture(t).Deployment
	agentClients := []string{agentClient}
	options := agentCutoffOptions(t, agentClients)
	runtime, err := New(db, scope, options)
	if err != nil {
		t.Fatal(err)
	}
	agentClients[0] = siblingAgentClient
	for _, invalid := range [][]string{{agentClient, agentClient}, {"invalid client"}} {
		options.AgentClients = invalid
		_, err := New(db, scope, options)
		requireCode(t, err, contract.InvalidArgument)
	}
	ctx := t.Context()
	operator := Actor{Principal: "operator"}
	allowed, err := runtime.CanManage(ctx, operator, ManagementRequest{Action: "revokeByClient", Target: agentClient})
	if !allowed || err != nil {
		t.Fatalf("registered agent-only client: %v, %v", allowed, err)
	}
	_, err = runtime.CanManage(ctx, operator, ManagementRequest{Action: "revokeByClient", Target: siblingAgentClient})
	requireCode(t, err, contract.InvalidArgument)
	_, err = runtime.Begin(ctx, agentClient, nil)
	requireCode(t, err, contract.InvalidArgument)
	_, err = runtime.Refresh(ctx, agentClient, Use{Handle: "unused"})
	requireCode(t, err, contract.InvalidArgument)
	_, err = runtime.RetryProviderCleanup(ctx, operator, agentClient)
	requireCode(t, err, contract.InvalidArgument)
	if status := runtime.CleanupClientOperation(ctx, agentClient, "cutoff"); status != ProviderCleanupConfirmed {
		t.Fatalf("cleanup for pure agent client returned %s", status)
	}
	if status := runtime.CleanupClientOperation(ctx, siblingAgentClient, "cutoff"); status != ProviderCleanupPending {
		t.Fatalf("cleanup for unknown client returned %s", status)
	}

	options.AgentClients = []string{agentClient}
	options.Clients = map[string]ClientLimits{agentClient: {AbsoluteMs: 300000, IdleMs: 60000}}
	mixed, err := New(db, scope, options)
	if err != nil {
		t.Fatal(err)
	}
	if status := mixed.CleanupClientOperation(ctx, agentClient, "cutoff"); status != ProviderCleanupPending {
		t.Fatalf("mixed client skipped human cleanup: %s", status)
	}
}

func TestPostgresAgentClientCutoff(t *testing.T) {
	dsn := os.Getenv("HEIMDALL_SESSION_AGENT_TEST_DB")
	if dsn == "" {
		t.Skip("disposable agent session database not configured")
	}
	db, err := sql.Open("postgres", dsn)
	if err != nil {
		t.Fatal("open PostgreSQL pool")
	}
	defer db.Close()
	ctx := t.Context()
	deployment := fixture(t).Deployment
	deployment.Environment = "agent-" + randomLabel()
	operator := Actor{Principal: "operator"}
	runtime, err := New(db, deployment, agentCutoffOptions(t, []string{agentClient, siblingAgentClient}))
	if err != nil {
		t.Fatal(err)
	}
	store, err := binding.NewStore(db)
	if err != nil {
		t.Fatal(err)
	}

	setup := func(clientID string) (func(string) binding.MachineIssue, func(binding.MachineIssue, string) (binding.Family, error)) {
		scope := binding.Scope{ProductID: deployment.ProductID, Environment: deployment.Environment,
			Issuer: deployment.Issuer, Audience: deployment.Audience, ClientID: clientID}
		subject, key, slot := "machine-"+randomLabel(), "key-"+clientID, "slot-"+clientID
		if _, err := store.Bind(ctx, scope, binding.BindCredential{
			Management: binding.Management{Actor: operator.Principal, OperationID: "register-" + clientID},
			AgentID:    "agent", CredentialID: slot,
			Registration: binding.MachineRegistration{Issuer: scope.Issuer, Subject: subject,
				Kind: binding.MachineEvidence, KeyIDs: []string{key}},
		}); err != nil {
			t.Fatal(err)
		}
		begin := func(id string) binding.MachineIssue {
			flow, err := store.Begin(ctx, scope, &binding.ExecutionBinding{CredentialID: slot, ExecutionID: id})
			if err != nil {
				t.Fatal(err)
			}
			flowDigest, err := binding.SecretDigest(flow.Flow)
			if err != nil {
				t.Fatal(err)
			}
			expiresAt := time.Now().Add(time.Minute).UnixMilli()
			return binding.MachineIssue{Flow: flow.Flow, CredentialID: slot, ExecutionID: id, ExpiresAt: expiresAt,
				Evidence: binding.Evidence{Kind: binding.MachineEvidence, Issuer: scope.Issuer, Subject: subject,
					ClientID: subject, Audience: []string{scope.Audience}, Active: true, ExpiresAt: expiresAt,
					Source: binding.MachineAssertion, ProofID: digest(id), FlowDigest: flowDigest, KeyID: key}}
		}
		verify := func(input binding.MachineIssue, handle string) (binding.Family, error) {
			return store.Verify(ctx, scope, handle, &binding.ExecutionBinding{
				CredentialID: input.CredentialID, ExecutionID: input.ExecutionID,
			})
		}
		return begin, verify
	}

	begin, verify := setup(agentClient)
	beginSibling, verifySibling := setup(siblingAgentClient)
	old := begin("existing")
	sibling := beginSibling("sibling")
	pending := begin("pending")
	issue := func(clientID string, input binding.MachineIssue) (binding.IssuedFamily, error) {
		return store.IssueMachine(ctx, binding.Scope{ProductID: deployment.ProductID, Environment: deployment.Environment,
			Issuer: deployment.Issuer, Audience: deployment.Audience, ClientID: clientID}, input)
	}
	oldFamily, err := issue(agentClient, old)
	if err != nil {
		t.Fatal(err)
	}
	siblingFamily, err := issue(siblingAgentClient, sibling)
	if err != nil {
		t.Fatal(err)
	}
	_, err = runtime.RevokeByClient(ctx, Actor{Principal: "reader"}, agentClient, "cutoff")
	requireCode(t, err, contract.Forbidden)
	_, err = runtime.RevokeByClient(ctx, operator, "unregistered", "cutoff")
	requireCode(t, err, contract.InvalidArgument)
	if _, err := verify(old, oldFamily.Handle); err != nil {
		t.Fatal(err)
	}

	first, err := runtime.RevokeByClient(ctx, operator, agentClient, "cutoff")
	if err != nil {
		t.Fatal(err)
	}
	if status := runtime.CleanupClientOperation(ctx, agentClient, "cutoff"); status != ProviderCleanupConfirmed {
		t.Fatalf("pure agent cutoff provider cleanup: %s", status)
	}
	_, err = verify(old, oldFamily.Handle)
	requireCode(t, err, contract.Unauthenticated)
	_, err = issue(agentClient, pending)
	requireCode(t, err, contract.Unauthenticated)
	if _, err := verifySibling(sibling, siblingFamily.Handle); err != nil {
		t.Fatal(err)
	}
	fresh := begin("fresh")
	freshFamily, err := issue(agentClient, fresh)
	if err != nil {
		t.Fatal(err)
	}
	replay, err := runtime.RevokeByClient(ctx, operator, agentClient, "cutoff")
	if err != nil || !replay.Replayed || replay.Revision != first.Revision {
		t.Fatalf("client cutoff replay: %v, %v", replay, err)
	}
	if _, err := verify(fresh, freshFamily.Handle); err != nil {
		t.Fatal(err)
	}
}
