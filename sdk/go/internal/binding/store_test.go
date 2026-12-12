package binding

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"database/sql/driver"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"strings"
	"testing"
	"time"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

var testScope = Scope{
	ProductID: "ledger", Environment: "verification", Issuer: "http://127.0.0.1:49893",
	Audience: "ledger-audience", ClientID: "client-id@ledger",
}

// scriptedDB records the request sent to PostgreSQL and injects result and
// transport behavior without requiring a real database for unit tests.
type scriptedDB struct {
	payload   string
	query     string
	opts      driver.TxOptions
	settings  string
	result    string
	queryErr  error
	commitErr error
	commits   int
	rollbacks int
}

func (script *scriptedDB) Connect(context.Context) (driver.Conn, error) {
	return scriptedConn{script}, nil
}

func (script *scriptedDB) Driver() driver.Driver { return script }
func (script *scriptedDB) Open(string) (driver.Conn, error) {
	return scriptedConn{script}, nil
}

type scriptedConn struct{ script *scriptedDB }

func (c scriptedConn) BeginTx(_ context.Context, opts driver.TxOptions) (driver.Tx, error) {
	c.script.opts = opts
	return c, nil
}

func (c scriptedConn) ExecContext(_ context.Context, query string, _ []driver.NamedValue) (driver.Result, error) {
	c.script.settings = query
	return driver.RowsAffected(0), nil
}

func (c scriptedConn) QueryContext(_ context.Context, query string, args []driver.NamedValue) (driver.Rows, error) {
	c.script.query = query
	c.script.payload = args[0].Value.(string)
	if c.script.queryErr != nil {
		return nil, c.script.queryErr
	}
	return &scriptedRows{result: c.script.result}, nil
}

func (c scriptedConn) Commit() error {
	c.script.commits++
	return c.script.commitErr
}

func (c scriptedConn) Rollback() error {
	c.script.rollbacks++
	return nil
}

func (scriptedConn) Close() error { return nil }
func (scriptedConn) Begin() (driver.Tx, error) {
	return nil, errors.New("expected an explicit isolation level")
}

func (scriptedConn) Prepare(string) (driver.Stmt, error) {
	return nil, errors.New("expected a direct query")
}

type scriptedRows struct{ result string }

func (*scriptedRows) Close() error      { return nil }
func (*scriptedRows) Columns() []string { return []string{"apply"} }

func (rows *scriptedRows) Next(dest []driver.Value) error {
	if rows.result == "" {
		return io.EOF
	}
	dest[0] = []byte(rows.result)
	rows.result = ""
	return nil
}

func openScript(t *testing.T, script *scriptedDB) *Store {
	t.Helper()
	db := sql.OpenDB(script)
	t.Cleanup(func() { db.Close() })
	store, err := NewStore(db)
	if err != nil {
		t.Fatal(err)
	}
	return store
}

func (script *scriptedDB) request(t *testing.T) projection {
	t.Helper()
	var request projection
	if err := json.Unmarshal([]byte(script.payload), &request); err != nil {
		t.Fatal("invalid SQL projection")
	}
	if request.Scope != testScope || request.Version != 1 ||
		script.query != "SELECT heimdall_bindings.apply($1::jsonb)" ||
		script.opts.Isolation != driver.IsolationLevel(sql.LevelReadCommitted) || script.opts.ReadOnly ||
		!strings.Contains(script.settings, "synchronous_commit = 'on'") ||
		!strings.Contains(script.settings, "statement_timeout") {
		t.Fatal("unexpected PostgreSQL transaction settings")
	}
	return request
}

func humanEvidence() Evidence {
	return Evidence{
		Kind: HumanEvidence, Issuer: testScope.Issuer, Subject: "ميرا 🐈 Case",
		Audience: []string{"unrelated", testScope.Audience}, ClientID: testScope.ClientID,
		Active: true, ExpiresAt: time.Now().Add(time.Minute).UnixMilli(),
		Source: AuthorizationCode, ProofID: strings.Repeat("a", 64),
	}
}

func testFamily(t *testing.T, evidence Evidence, kind FamilyKind, revision int64) string {
	t.Helper()
	now := time.Now().UnixMilli()
	family := Family{
		FamilyID: "5737f21645db49e4a7bcaf3d11931e9f", Kind: kind,
		Revision: revision, IssuedAt: now, ExpiresAt: now + 60_000,
	}
	if kind == HumanFamily {
		family.Principal, _ = contract.EncodeIdentity(evidence.Issuer, evidence.Subject)
	} else {
		family.Principal = "worker-agent"
		family.CredentialID = "slot"
		family.ExecutionID = "execution"
	}
	encoded, err := json.Marshal(family)
	if err != nil {
		t.Fatal(err)
	}
	return string(encoded)
}

func checkedDigest(t *testing.T, secret string) string {
	t.Helper()
	bytes, err := base64.RawURLEncoding.Strict().DecodeString(secret)
	if err != nil || len(bytes) != 32 {
		t.Fatal("expected a canonical 32-byte secret")
	}
	sum := sha256.Sum256(bytes)
	return hex.EncodeToString(sum[:])
}

func TestHumanFlowAndRefreshProjections(t *testing.T) {
	ctx := context.Background()
	script := &scriptedDB{result: "{}"}
	store := openScript(t, script)
	flow, err := store.Begin(ctx, testScope, nil)
	if err != nil {
		t.Fatal(err)
	}
	if request := script.request(t); request.Op != "begin" || request.Flow != checkedDigest(t, flow.Flow) {
		t.Fatal("flow was projected incorrectly")
	}

	evidence := humanEvidence()
	evidence.FlowDigest = checkedDigest(t, flow.Flow)
	refresh := strings.Repeat("b", 64)
	script.result = testFamily(t, evidence, HumanFamily, 1)
	issued, err := store.IssueHuman(ctx, testScope, HumanIssue{
		Flow: flow.Flow, Evidence: evidence, ExpiresAt: evidence.ExpiresAt - 1000, RefreshDigest: &refresh,
	})
	if err != nil {
		t.Fatal(err)
	}
	expected, _ := contract.EncodeIdentity(testScope.Issuer, evidence.Subject)
	req := script.request(t)
	if req.Op != "issue" || req.Kind != HumanFamily || req.Flow != checkedDigest(t, flow.Flow) ||
		req.FlowDigest != evidence.FlowDigest ||
		req.Handle != checkedDigest(t, issued.Handle) || !familyPattern.MatchString(req.FamilyID) ||
		req.Principal != expected || req.Machine != "" || req.AccessUntil != evidence.ExpiresAt ||
		req.ExpiresAt != evidence.ExpiresAt-1000 || req.Proof != evidence.ProofID || req.RefreshDigest != refresh ||
		strings.Contains(script.payload, flow.Flow) || strings.Contains(script.payload, issued.Handle) ||
		strings.Contains(script.payload, "evidence") {
		t.Fatal("human issue projected a wrong field or exposed trusted input")
	}

	script.result = testFamily(t, evidence, HumanFamily, 1)
	reserved, err := store.Reserve(ctx, testScope, issued.Handle)
	if err != nil {
		t.Fatal(err)
	}
	req = script.request(t)
	if req.Op != "reserve" || req.Handle != checkedDigest(t, issued.Handle) ||
		req.Attempt != checkedDigest(t, reserved.Attempt) {
		t.Fatal("refresh reservation was projected incorrectly")
	}

	evidence.Source, evidence.ProofID, evidence.FlowDigest = RefreshExchange, refresh, ""
	script.result = testFamily(t, evidence, HumanFamily, 2)
	nextRefresh := strings.Repeat("c", 64)
	finished, err := store.Finish(ctx, testScope, FinishRefresh{
		Handle: issued.Handle, Attempt: reserved.Attempt, Evidence: evidence, RefreshDigest: nextRefresh,
	})
	if err != nil {
		t.Fatal(err)
	}
	req = script.request(t)
	if req.Op != "finish" || req.Handle != checkedDigest(t, issued.Handle) ||
		req.Attempt != checkedDigest(t, reserved.Attempt) || req.RefreshDigest != nextRefresh ||
		req.Proof != refresh || req.Principal != expected || req.AccessUntil != evidence.ExpiresAt || req.FlowDigest != "" ||
		finished.Revision != 2 || strings.Contains(script.payload, reserved.Attempt) {
		t.Fatal("refresh finish was projected incorrectly")
	}
}

func TestMachineAndManagementProjections(t *testing.T) {
	ctx := context.Background()
	script := &scriptedDB{result: `{"revision":0,"replayed":false}`}
	store := openScript(t, script)
	registration := MachineRegistration{
		Kind: MachineEvidence, Issuer: testScope.Issuer, Subject: "provider-subject", KeyIDs: []string{"provider-key"},
	}
	input := BindCredential{
		Management: Management{Actor: "ops", OperationID: "bind-op"}, AgentID: "worker-agent",
		CredentialID: "slot", Registration: registration,
	}
	if receipt, err := store.Bind(ctx, testScope, input); err != nil || receipt.Revision != 0 {
		t.Fatal("bind did not return its receipt", err)
	}
	encoded, _ := contract.EncodeIdentity(testScope.Issuer, registration.Subject)
	machine := digest([]byte(encoded))
	req := script.request(t)
	if req.Op != "bind" || req.Machine != machine || req.KeyID != "provider-key" ||
		req.Principal != "" || req.Actor != "ops" || req.OperationID != "bind-op" ||
		strings.Contains(script.payload, "provider-subject") {
		t.Fatal("machine registration was projected incorrectly")
	}

	evidence := humanEvidence()
	evidence.Kind, evidence.Source = MachineEvidence, MachineAssertion
	evidence.Subject, evidence.ClientID = registration.Subject, registration.Subject
	evidence.KeyID = registration.KeyIDs[0]
	script.result = "{}"
	flow, err := store.Begin(ctx, testScope, &ExecutionBinding{"slot", "execution"})
	if err != nil {
		t.Fatal(err)
	}
	evidence.FlowDigest = checkedDigest(t, flow.Flow)
	req = script.request(t)
	if req.Op != "begin" || req.Flow != evidence.FlowDigest ||
		req.CredentialID != "slot" || req.ExecutionID != "execution" {
		t.Fatal("machine begin was projected incorrectly")
	}

	script.result = testFamily(t, evidence, AgentFamily, 1)
	grant, err := store.IssueMachine(ctx, testScope, MachineIssue{
		Flow: flow.Flow, Evidence: evidence, ExpiresAt: evidence.ExpiresAt, CredentialID: "slot", ExecutionID: "execution",
	})
	if err != nil {
		t.Fatal(err)
	}
	req = script.request(t)
	if req.Op != "issue" || req.Machine != machine || req.KeyID != evidence.KeyID || req.Kind != AgentFamily ||
		req.FlowDigest != evidence.FlowDigest ||
		req.Principal != "" || req.RefreshDigest != "" || req.CredentialID != "slot" ||
		req.ExecutionID != "execution" || req.Handle != checkedDigest(t, grant.Handle) {
		t.Fatal("machine issue was projected incorrectly")
	}

	script.result = testFamily(t, evidence, AgentFamily, 1)
	if _, err := store.Verify(ctx, testScope, grant.Handle, &ExecutionBinding{"slot", "execution"}); err != nil {
		t.Fatal(err)
	}
	req = script.request(t)
	if req.Op != "verify" || req.Handle != checkedDigest(t, grant.Handle) ||
		req.CredentialID != "slot" || req.ExecutionID != "execution" || req.Machine != "" {
		t.Fatal("machine verification was projected incorrectly")
	}

	script.result = `{"revision":2,"replayed":false}`
	input.OperationID, input.CredentialID = "rotate-op", "new-slot"
	if _, err := store.Rotate(ctx, testScope, RotateCredential{input, "slot"}); err != nil {
		t.Fatal(err)
	}
	req = script.request(t)
	if req.Op != "rotate" || req.PreviousID != "slot" || req.CredentialID != "new-slot" {
		t.Fatal("rotation was projected incorrectly")
	}

	script.result = `{"revision":3,"replayed":true}`
	person := humanEvidence()
	receipt, err := store.Revoke(ctx, testScope, RevokeBinding{
		Management: Management{"ops", "revoke-op"}, TargetType: TargetHuman, TargetID: person.Subject,
	})
	if err != nil || !receipt.Replayed || receipt.Revision != 3 {
		t.Fatal("revoke did not return its receipt", err)
	}
	expected, _ := contract.EncodeIdentity(testScope.Issuer, person.Subject)
	req = script.request(t)
	if req.Op != "revoke" || req.TargetType != TargetHuman || req.TargetID != expected {
		t.Fatal("human revocation was projected incorrectly")
	}
}

func TestStorageFailureDistinctions(t *testing.T) {
	ctx := context.Background()
	for _, code := range []contract.Code{
		contract.Unauthenticated, contract.InvalidArgument, contract.Conflict, contract.Unavailable, contract.AuditUnavailable,
	} {
		script := &scriptedDB{result: `{"code":"` + string(code) + `"}`}
		_, err := openScript(t, script).Begin(ctx, testScope, nil)
		if !errors.Is(err, contract.NewError(code, "")) || script.commits != 1 {
			t.Fatal("SQL refusal was not committed or mapped correctly", err)
		}
	}

	commitLoss := &scriptedDB{
		result: `{"revision":1,"replayed":false}`, commitErr: errors.New("secret transport details"),
	}
	_, err := openScript(t, commitLoss).Revoke(ctx, testScope, RevokeBinding{
		Management: Management{"ops", "known-op"}, TargetType: TargetProduct, TargetID: "*",
	})
	var outcome *contract.Error
	if !errors.As(err, &outcome) || outcome.Code != contract.OutcomeUnknown || outcome.OperationID != "known-op" {
		t.Fatal("lost commit did not preserve the operation ID", err)
	}
	badRead := &scriptedDB{queryErr: errors.New("secret connection info")}
	handle, _ := newSecret()
	_, err = openScript(t, badRead).Verify(ctx, testScope, handle, nil)
	if !errors.Is(err, contract.ErrUnavailable) || badRead.commits != 0 || badRead.rollbacks != 1 {
		t.Fatal("failed read did not roll back safely", err)
	}

	cancelled, cancel := context.WithCancel(ctx)
	cancel()
	noDispatch := &scriptedDB{}
	_, err = openScript(t, noDispatch).Begin(cancelled, testScope, nil)
	if !errors.Is(err, contract.ErrCancelled) || noDispatch.query != "" || noDispatch.settings != "" {
		t.Fatal("cancellation did not prevent dispatch", err)
	}
}
