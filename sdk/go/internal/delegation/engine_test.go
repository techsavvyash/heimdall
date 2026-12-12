package delegation

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"os"
	"slices"
	"strings"
	"testing"

	_ "github.com/lib/pq"
	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

type fixtureStep struct {
	Op, ID, Key, Actor, Recipient, Subject, ParentTask, Reference, Client, Audience string
	Workspace, Target, ProofFrom, Purpose, Expected, Initiator, Proof               string
	Mode                                                                            Mode
	Targets, WantLineage                                                            []string
	ExpiresAt, Generation, Revision, Now                                            int64
	Redelegate, Allowed, Available                                                  bool
	WantActor, WantAuthority, WantInitiator                                         string
	WantDeadline, WantRevision                                                      int64
}

type fixtureCase struct {
	Name   string
	Limits Limits
	Steps  []fixtureStep
}

type fixtureData struct {
	Now            int64
	Actors         map[string]ActorRef
	Targets        map[string]Target
	InvalidLimits  []Limits
	LimitProofs    map[string][]int
	MalformedState []json.RawMessage
	Cases          []fixtureCase
}

func loadFixture(t *testing.T) fixtureData {
	t.Helper()
	body, err := os.ReadFile("../../../../contracts/fixtures/delegation.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixture fixtureData
	if err := json.Unmarshal(body, &fixture); err != nil {
		t.Fatal(err)
	}
	return fixture
}

type memorySnapshot map[string]StateRecord

func (m memorySnapshot) Grant(_ context.Context, id string) (*GrantRecord, error) {
	record, _ := m["grant:"+id].(*GrantRecord)
	return record, nil
}

func (m memorySnapshot) Instruction(_ context.Context, id string) (*InstructionRecord, error) {
	record, _ := m["instruction:"+id].(*InstructionRecord)
	return record, nil
}

func (m memorySnapshot) Execution(_ context.Context, id string) (*ExecutionRecord, error) {
	record, _ := m["execution:"+id].(*ExecutionRecord)
	return record, nil
}

func (m memorySnapshot) Put(_ context.Context, record StateRecord, previousRevision int64, _ ...func() error) error {
	h := record.header()
	key := h.Kind + ":" + h.ID
	prior := m[key]
	if (prior == nil && previousRevision != 0) || (prior != nil && prior.header().Revision != previousRevision) {
		return contract.ErrConflict
	}
	m[key] = record
	return nil
}

type memoryReceipt struct {
	digest string
	result OperationReceipt
}

type memoryStore struct {
	records  map[Scope]memorySnapshot
	receipts map[[4]string]memoryReceipt
}

func newMemoryStore() *memoryStore {
	return &memoryStore{records: make(map[Scope]memorySnapshot), receipts: make(map[[4]string]memoryReceipt)}
}

func (m *memoryStore) Read(ctx context.Context, scope Scope, action func(context.Context, Snapshot) error) error {
	if err := contract.CheckCancellation(ctx); err != nil {
		return err
	}
	return action(ctx, m.records[scope])
}

func (m *memoryStore) Write(ctx context.Context, scope Scope, operationID, digest string,
	action func(context.Context, WriteSnapshot) (OperationReceipt, error)) (OperationReceipt, error) {
	key := [4]string{scope.ProductID, scope.Environment, scope.WorkspaceID, operationID}
	if old, exists := m.receipts[key]; exists {
		if old.digest != digest {
			return OperationReceipt{}, contract.ErrConflict
		}
		return old.result, nil
	}
	next := maps.Clone(m.records[scope])
	if next == nil {
		next = make(memorySnapshot)
	}
	result, err := action(ctx, next)
	if err != nil {
		return OperationReceipt{}, err
	}
	m.records[scope] = next
	m.receipts[key] = memoryReceipt{digest: digest, result: result}
	return result, nil
}

type fixtureLive struct {
	available   bool
	generations map[string]int64
	rules       []fixtureStep
	db          *sql.DB
}

func (f *fixtureLive) Eligibility(ctx context.Context, _ Scope, actor ActorRef) (int64, error) {
	if !f.available {
		return 0, contract.ErrUnavailable
	}
	if f.db != nil {
		var marker int
		if err := f.db.QueryRowContext(ctx, "SELECT 1").Scan(&marker); err != nil {
			return 0, contract.ErrUnavailable
		}
	}
	if generation, exists := f.generations[actor.Subject]; exists {
		return generation, nil
	}
	return 1, nil
}

func (f *fixtureLive) Check(_ context.Context, _ Scope, check AuthorityCheck) (bool, error) {
	if !f.available {
		return false, contract.ErrUnavailable
	}
	for i := len(f.rules) - 1; i >= 0; i-- {
		rule := f.rules[i]
		if rule.Purpose == check.Purpose &&
			(rule.Subject == "" || rule.Subject == check.Subject.Subject) &&
			(rule.Actor == "" || rule.Actor == check.Actor.Subject) &&
			(rule.Client == "" || rule.Client == check.ClientID) &&
			(rule.Initiator == "" || (check.Initiator != nil && rule.Initiator == check.Initiator.Subject)) &&
			(rule.Recipient == "" || (check.Recipient != nil && rule.Recipient == check.Recipient.Subject)) {
			return rule.Allowed, nil
		}
	}
	return true, nil
}

type fixtureRun struct {
	*fixtureLive
	fixture            fixtureData
	engine             *Engine
	executions         map[string]ExecutionEvidence
	issuingExecutions  map[string]bool
	verifyIssuingAgent func(context.Context, ExecutionEvidence) (bool, error)
	now                int64
	workspace          string
}

func bindingDigest(id string) string {
	sum := sha256.Sum256([]byte(id))
	return hex.EncodeToString(sum[:])
}

func (f *fixtureRun) scope(step fixtureStep) Scope {
	scope := Scope{ProductID: "phase3", Environment: "test", WorkspaceID: f.workspace}
	if step.Workspace != "" {
		scope.WorkspaceID += "-" + step.Workspace
	}
	return scope
}

func (s fixtureStep) operation(index int) string {
	if s.Key != "" {
		return s.Key
	}
	return fmt.Sprintf("op-%d", index)
}

func (f *fixtureRun) dispatch(ctx context.Context, step fixtureStep, index int) (any, error) {
	scope := f.scope(step)
	operationID := step.operation(index)
	caller := Caller{Actor: f.fixture.Actors[step.Actor], ClientID: "operator", Audience: "product"}
	if step.Client != "" {
		caller.ClientID = step.Client
	}
	if step.ParentTask != "" {
		execution := f.executions[step.ParentTask]
		caller.ClientID = execution.ClientID
		caller.Execution = &execution
	}
	targets := make([]Target, 0, len(step.Targets))
	for _, key := range step.Targets {
		targets = append(targets, f.fixture.Targets[key])
	}
	switch step.Op {
	case "time":
		f.now = step.Now
	case "generation":
		f.generations[step.Actor] = step.Generation
	case "rule":
		f.rules = append(f.rules, step)
	case "issuingAgent":
		f.issuingExecutions[step.ID] = step.Allowed
	case "issuingAgentVerifier":
		f.engine.issuingAgent = nil
		if step.Available {
			f.engine.issuingAgent = f.verifyIssuingAgent
		}
	case "dependency":
		f.available = step.Available
	case "grant":
		return f.engine.CreateGrant(ctx, scope, CreateGrant{
			OperationID: operationID, GrantID: step.ID, Caller: caller, Recipient: f.fixture.Actors[step.Recipient],
			Targets: targets, ExpiresAt: step.ExpiresAt, AllowRedelegation: step.Redelegate,
		})
	case "revoke":
		return f.engine.RevokeGrant(ctx, scope, RevokeGrant{
			OperationID: operationID, GrantID: step.ID, Caller: caller, ExpectedRevision: step.Revision,
		})
	case "restrict":
		return f.engine.RestrictGrant(ctx, scope, RestrictGrant{
			RevokeGrant: RevokeGrant{OperationID: operationID, GrantID: step.ID, Caller: caller, ExpectedRevision: step.Revision},
			Targets:     targets, ExpiresAt: step.ExpiresAt, AllowRedelegation: step.Redelegate,
		})
	case "instruct":
		return f.engine.AuthorizeInstruction(ctx, scope, AuthorizeInstruction{
			OperationID: operationID, InstructionID: step.ID, Caller: caller, Executor: f.fixture.Actors[step.Recipient],
			Target: f.fixture.Targets[step.Target], ExpiresAt: step.ExpiresAt,
		})
	case "bind":
		evidence := ExecutionEvidence{
			Executor: f.fixture.Actors[step.Actor], ExecutionID: step.ID, ClientID: "executor", Audience: "product",
			Mode: step.Mode, AuthorityID: step.Reference, ProofDigest: bindingDigest(step.ID),
		}
		if step.Client != "" {
			evidence.ClientID = step.Client
		}
		if step.Audience != "" {
			evidence.Audience = step.Audience
		}
		f.executions[step.ID] = evidence
		return f.engine.BindExecution(ctx, scope, BindExecution{
			OperationID: operationID, Evidence: evidence, Targets: targets, ExpiresAt: step.ExpiresAt,
		})
	case "check", "verify":
		evidence := f.executions[step.ID]
		if step.Mode != "" {
			evidence.Mode = step.Mode
		}
		if evidence.Mode == Independent {
			evidence.AuthorityID = ""
		}
		if step.Client != "" {
			evidence.ClientID = step.Client
		}
		if step.Audience != "" {
			evidence.Audience = step.Audience
		}
		if step.Reference != "" {
			evidence.AuthorityID = step.Reference
		}
		if step.ProofFrom != "" {
			evidence.ProofDigest = bindingDigest(step.ProofFrom)
		}
		if step.Op == "verify" {
			return f.engine.VerifyExecution(ctx, scope, evidence)
		}
		return f.engine.CheckExecution(ctx, scope, evidence, f.fixture.Targets[step.Target])
	default:
		return nil, fmt.Errorf("unknown fixture step %q", step.Op)
	}
	return nil, nil
}

func reportFixture(t *testing.T, record map[string]any) {
	t.Helper()
	path := os.Getenv("HEIMDALL_AUTHORITY_FIXTURE_REPORT")
	if path == "" {
		return
	}
	record["pid"] = os.Getpid()
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_APPEND, 0600)
	if err != nil {
		t.Fatal(err)
	}
	writeErr := json.NewEncoder(file).Encode(record)
	if err := errors.Join(writeErr, file.Close()); err != nil {
		t.Fatal(err)
	}
}

func assertNoGrant(t *testing.T, store Store, scope Scope, grantID string) {
	t.Helper()
	err := store.Read(t.Context(), scope, func(ctx context.Context, snapshot Snapshot) error {
		grant, err := snapshot.Grant(ctx, grantID)
		if grant != nil {
			return errors.New("refused grant reached storage")
		}
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
}

func runCase(t *testing.T, fixture fixtureData, testCase fixtureCase, store Store, workspace string, db *sql.DB) {
	t.Helper()
	run := fixtureRun{
		fixtureLive: &fixtureLive{available: true, generations: make(map[string]int64), db: db},
		fixture:     fixture, executions: make(map[string]ExecutionEvidence), issuingExecutions: make(map[string]bool),
		now: fixture.Now, workspace: workspace,
	}
	var err error
	run.verifyIssuingAgent = func(ctx context.Context, source ExecutionEvidence) (bool, error) {
		if db != nil {
			var marker int
			if err := db.QueryRowContext(ctx, "SELECT 1").Scan(&marker); err != nil {
				return false, contract.ErrUnavailable
			}
		}
		active, exists := run.issuingExecutions[source.ExecutionID]
		return !exists || active, nil
	}
	run.engine, err = NewEngine(store, run.fixtureLive, EngineOptions{
		Delegation: &testCase.Limits, Now: func() int64 { return run.now }, IssuingAgent: run.verifyIssuingAgent,
	})
	if err != nil {
		t.Fatal(err)
	}
	_, offline := store.(*memoryStore)
	var deadline int64
	for i, step := range testCase.Steps {
		result, err := run.dispatch(t.Context(), step, i)
		label := fmt.Sprintf("step %d %s %s", i, step.Op, step.ID)
		if step.Expected != "" {
			var domain *contract.Error
			if !errors.As(err, &domain) || string(domain.Code) != step.Expected {
				t.Fatalf("%s wanted %s, got %v", label, step.Expected, err)
			}
			switch step.Proof {
			case "":
			case "at-deadline":
				if run.now != deadline || !errors.Is(err, contract.ErrForbidden) {
					t.Fatalf("%s: expected refusal at %d, got %v at %d", label, deadline, err, run.now)
				}
				if offline {
					reportFixture(t, map[string]any{"boundary": "at-deadline", "now": run.now})
				}
			default:
				if step.Op != "grant" || !errors.Is(err, contract.ErrForbidden) {
					t.Fatalf("%s: proof requires a refused grant", label)
				}
				scope := run.scope(step)
				if !offline {
					break
				}
				assertNoGrant(t, store, scope, step.ID)
				scenario, profile := "A1", strings.Replace(testCase.Name, "-to-", "-", 1)
				if step.Proof == "deadline-exceeds-limit" {
					scenario, profile = "A6", "standard"
				}
				reportFixture(t, map[string]any{
					"scenario": scenario, "profile": profile, "name": step.Proof,
					"outcome": string(domain.Code), "observations": []string{"no-grant"},
					"operationId": step.operation(i), "workspace": scope.WorkspaceID,
					"productId": scope.ProductID, "environment": scope.Environment,
				})
			}
			continue
		}
		if err != nil {
			t.Fatalf("%s: %v", label, err)
		}
		if step.WantRevision != 0 && result.(OperationReceipt).Revision != step.WantRevision {
			t.Fatalf("%s: receipt has the wrong revision", label)
		}
		execution, _ := result.(ExecutionContext)
		if step.Proof == "before-deadline" {
			deadline = execution.ExpiresAt
			if run.now != deadline-1 {
				t.Fatalf("%s: expected success one millisecond before %d, checked at %d", label, deadline, run.now)
			}
		}
		if (step.WantActor != "" && execution.Actor != fixture.Actors[step.WantActor]) ||
			(step.WantAuthority != "" && execution.Authority != fixture.Actors[step.WantAuthority]) ||
			(step.WantInitiator != "" && (execution.Initiator == nil || *execution.Initiator != fixture.Actors[step.WantInitiator])) ||
			(step.WantDeadline != 0 && execution.ExpiresAt != step.WantDeadline) {
			t.Fatalf("%s: execution attribution or deadline differs from fixture", label)
		}
		if len(step.WantLineage) != 0 {
			var ids []string
			for _, grant := range execution.GrantLineage {
				ids = append(ids, grant.ID)
			}
			if !slices.Equal(ids, step.WantLineage) {
				t.Fatalf("%s: lineage %v, want %v", label, ids, step.WantLineage)
			}
		}
	}
}

func TestDelegationFixtures(t *testing.T) {
	fixture := loadFixture(t)
	for _, testCase := range fixture.Cases {
		t.Run(testCase.Name, func(t *testing.T) {
			runCase(t, fixture, testCase, newMemoryStore(), "north", nil)
		})
	}
}

func TestMalformedInstructionState(t *testing.T) {
	for _, body := range loadFixture(t).MalformedState {
		var h stateHeader
		if err := json.Unmarshal(body, &h); err != nil {
			t.Fatal(err)
		}
		var record StateRecord = &InstructionRecord{}
		if h.Kind == "execution" {
			record = &ExecutionRecord{}
		}
		t.Run(h.ID, func(t *testing.T) {
			if err := decodeState(body, h.Kind, h.ID, record); !errors.Is(err, contract.ErrUnavailable) {
				t.Fatalf("malformed durable authorization returned %v", err)
			}
		})
	}
}

func TestExplicitDelegationLimits(t *testing.T) {
	fixture := loadFixture(t)
	live := &fixtureLive{available: true}
	for _, limits := range fixture.InvalidLimits {
		if _, err := NewEngine(newMemoryStore(), live, EngineOptions{Delegation: &limits}); !errors.Is(err, contract.ErrInvalidArgument) {
			t.Fatalf("invalid limit %+v returned %v", limits, err)
		}
	}
	store := newMemoryStore()
	now := func() int64 { return fixture.Now }
	disabled, err := NewEngine(store, live, EngineOptions{Now: now})
	if err != nil {
		t.Fatal(err)
	}
	enabled, err := NewEngine(store, live, EngineOptions{Now: now, Delegation: &Limits{MaxDepth: 1, MaxLifetimeMS: 1000}})
	if err != nil {
		t.Fatal(err)
	}
	scope := Scope{ProductID: "phase3", Environment: "test", WorkspaceID: "north"}
	for name, indexes := range fixture.LimitProofs {
		for _, index := range indexes {
			if _, err := NewEngine(store, live, EngineOptions{Delegation: &fixture.InvalidLimits[index]}); !errors.Is(err, contract.ErrInvalidArgument) {
				t.Fatalf("%s returned %v", name, err)
			}
		}
		grant := CreateGrant{
			GrantID: name, OperationID: "configure-" + name,
			Recipient: fixture.Actors["agentA"], Targets: []Target{fixture.Targets["readA"]},
			Caller:    Caller{Actor: fixture.Actors["humanA"], ClientID: "operator", Audience: "product"},
			ExpiresAt: fixture.Now + 1000,
		}
		if _, err := disabled.CreateGrant(t.Context(), scope, grant); !errors.Is(err, contract.ErrForbidden) {
			t.Fatalf("%s: delegation enabled without limits", name)
		}
		assertNoGrant(t, store, scope, grant.GrantID)
		if receipt, err := enabled.CreateGrant(t.Context(), scope, grant); err != nil || receipt.Kind != "grant" || receipt.ID != name {
			t.Fatalf("%s: the same input with delegation enabled returned %v", name, err)
		}
		reportFixture(t, map[string]any{
			"scenario": "A6", "profile": "standard", "name": name, "outcome": "invalid-config",
			"observations": []string{"delegation-disabled"}, "operationId": grant.OperationID,
			"workspace": scope.WorkspaceID, "productId": scope.ProductID, "environment": scope.Environment,
		})
	}
}

func TestPostgresDelegationFixtures(t *testing.T) {
	dsn := os.Getenv("HEIMDALL_TEST_DELEGATION_DB")
	if dsn == "" {
		t.Skip("disposable PostgreSQL not configured")
	}
	db, err := sql.Open("postgres", dsn)
	if err != nil {
		t.Fatal("open PostgreSQL")
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	store := NewPostgresStore(db)
	fixture := loadFixture(t)
	for i, testCase := range fixture.Cases {
		t.Run(testCase.Name, func(t *testing.T) {
			runCase(t, fixture, testCase, store, fmt.Sprintf("go-%d-%d", os.Getpid(), i), db)
		})
	}
}

func TestPostgresDelegationPair(t *testing.T) {
	if os.Getenv("HEIMDALL_TEST_DELEGATION_PAIR") != "revoke" {
		t.Skip("paired storage exercise not configured")
	}
	db, err := sql.Open("postgres", os.Getenv("HEIMDALL_TEST_DELEGATION_DB"))
	if err != nil {
		t.Fatal("open PostgreSQL")
	}
	defer db.Close()

	fixture := loadFixture(t)
	index := slices.IndexFunc(fixture.Cases, func(c fixtureCase) bool { return c.Name == "agent-to-agent" })
	if index < 0 {
		t.Fatal("missing agent delegation fixture")
	}
	testCase := fixture.Cases[index]
	testCase.Steps = append(testCase.Steps,
		fixtureStep{Op: "revoke", ID: "grant", Actor: "agentA", ParentTask: "issuing", Revision: 1, WantRevision: 2},
		fixtureStep{Op: "check", ID: "task", Target: "readA", Expected: "forbidden"},
	)
	scope := os.Getenv("HEIMDALL_TEST_DELEGATION_PAIR_SCOPE")
	if scope == "" {
		scope = "sdk-pair"
	}
	runCase(t, fixture, testCase, NewPostgresStore(db), scope, nil)
}

func TestPostgresRejectsChangedObservedRevision(t *testing.T) {
	dsn := os.Getenv("HEIMDALL_TEST_DELEGATION_DB")
	if dsn == "" {
		t.Skip("disposable PostgreSQL not configured")
	}
	db, err := sql.Open("postgres", dsn)
	if err != nil {
		t.Fatal("open PostgreSQL")
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	store := NewPostgresStore(db)
	fixture := loadFixture(t)
	scope := Scope{ProductID: "phase3", Environment: "test", WorkspaceID: fmt.Sprintf("go-stale-%d", os.Getpid())}
	caller := Caller{Actor: fixture.Actors["humanA"], ClientID: "operator", Audience: "product"}
	engine, err := NewEngine(store, &fixtureLive{available: true}, EngineOptions{
		Delegation: &Limits{MaxDepth: 1, MaxLifetimeMS: 1000},
		Now:        func() int64 { return fixture.Now },
	})
	if err != nil {
		t.Fatal(err)
	}
	_, err = engine.CreateGrant(t.Context(), scope, CreateGrant{
		OperationID: "create", GrantID: "grant", Caller: caller, Recipient: fixture.Actors["agentA"],
		Targets: []Target{fixture.Targets["readA"]}, ExpiresAt: fixture.Now + 1000,
	})
	if err != nil {
		t.Fatal(err)
	}
	checks := 0
	err = store.Read(t.Context(), scope, func(ctx context.Context, snapshot Snapshot) error {
		if _, err := snapshot.Grant(ctx, "grant"); err != nil {
			return err
		}
		checks++
		_, err := engine.RevokeGrant(ctx, scope, RevokeGrant{
			OperationID: "revoke", GrantID: "grant", Caller: caller, ExpectedRevision: 1,
		})
		return err
	})
	if !errors.Is(err, contract.ErrUnavailable) || checks != 1 {
		t.Fatalf("stale read returned %v after %d callbacks", err, checks)
	}
}

func TestPostgresRefusesExpiredStagedMutation(t *testing.T) {
	dsn := os.Getenv("HEIMDALL_TEST_DELEGATION_DB")
	if dsn == "" {
		t.Skip("disposable PostgreSQL not configured")
	}
	db, err := sql.Open("postgres", dsn)
	if err != nil {
		t.Fatal("open PostgreSQL")
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	fixture := loadFixture(t)
	expiresAt, remaining := fixture.Now+1000, 2
	expireAtCommit := true
	engine, err := NewEngine(NewPostgresStore(db), &fixtureLive{available: true}, EngineOptions{
		Delegation: &Limits{MaxDepth: 1, MaxLifetimeMS: 1000},
		Now: func() int64 {
			if expireAtCommit {
				remaining--
				if remaining < 0 {
					return expiresAt
				}
			}
			return fixture.Now
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	scope := Scope{ProductID: "phase3", Environment: "test", WorkspaceID: fmt.Sprintf("go-expiry-%d", os.Getpid())}
	command := CreateGrant{
		OperationID: "create", GrantID: "grant",
		Caller:    Caller{Actor: fixture.Actors["humanA"], ClientID: "operator", Audience: "product"},
		Recipient: fixture.Actors["agentA"], Targets: []Target{fixture.Targets["readA"]}, ExpiresAt: expiresAt,
	}
	if _, err := engine.CreateGrant(t.Context(), scope, command); !errors.Is(err, contract.ErrForbidden) {
		t.Fatalf("expired staged grant returned %v", err)
	}
	expireAtCommit = false
	if result, err := engine.CreateGrant(t.Context(), scope, command); err != nil || result.Revision != 1 {
		t.Fatalf("retry returned %+v, %v", result, err)
	}
}
