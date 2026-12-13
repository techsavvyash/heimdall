package policy

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"testing"
	"time"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

const fixtureDir = "../../../contracts/fixtures/"

type runFixture struct {
	Name           string
	Action         string
	Attributes     map[string]any
	ActorLimit     any
	AuthorityLimit any
	ObservedOffset *int64
	Creator        bool
	NoInitiator    bool
	ClockOffset    int64
	CheckError     string
	Cancelled      bool
	Error          string
	Allowed        bool
	BindingDigest  string
}

type fixture struct {
	Source       string
	Declarations Declarations
	Subjects     struct{ Actor, Authority, Initiator Subject }
	Scope        Scope
	NowMillis    int64
	Runs         []runFixture
	InvalidJSON  []string
	InvalidYAML  []string
	Digest       string
}

func readFixture(t *testing.T, name string) []byte {
	t.Helper()
	source, err := os.ReadFile(fixtureDir + name)
	if err != nil {
		t.Fatal(err)
	}
	return source
}

func nativeDocument() Document {
	return Document{
		SchemaVersion: 1,
		Attributes: map[string]AttributeDeclaration{
			"actor.limit":        {Type: ScalarType(Integer), Source: Resolver, MaxAge: "2000ms"},
			"authority.limit":    {Type: ScalarType(Integer), Source: Resolver},
			"actor.label":        {Type: ScalarType(String), Source: PerCall},
			"initiator.approved": {Type: ScalarType(Boolean), Source: PerCall},
			"resource.amount":    {Type: ScalarType(Integer), Source: PerCall},
			"workspace.span":     {Type: ScalarType(Duration), Source: PerCall},
		},
		Permissions: map[string]Expression{
			"approve": AllOf(
				Workspace("expense.approve"),
				Role("reviewer", Actor),
				Not(Relation("creator")),
				LessThanOrEqual(ResourceAttributes.Integer("amount"), ActorAttributes.Integer("limit")),
				LessThanOrEqual(ResourceAttributes.Integer("amount"), ActorAttributes.Integer("limit")),
				GreaterThan(AuthorityAttributes.Integer("limit"), ActorAttributes.Integer("limit")),
				InSet(ActorAttributes.String("label"), Literal(SetType(String), []string{"\u2028", "editor", "é", "🙂", "é", "<", "é"})),
			),
			"bounds": AllOf(
				GreaterThanOrEqual(ResourceAttributes.Integer("amount"), Literal(ScalarType(Integer), -safeMax)),
				LessThanOrEqual(ResourceAttributes.Integer("amount"), Literal(ScalarType(Integer), safeMax)),
			),
			"expiry": Unexpired(Deadline(
				Literal(ScalarType(Timestamp), "2026-12-12T00:00:00.000Z"),
				Literal(ScalarType(Duration), "1s"),
			)),
			"expiry_dynamic": Unexpired(Deadline(Now(), WorkspaceAttributes.Duration("span"))),
			"initiated":      Equal(InitiatorAttributes.Boolean("approved"), Literal(ScalarType(Boolean), true)),
			"negation": AnyOf(
				Workspace("expense.approve"),
				Not(Equal(ResourceAttributes.Integer("amount"), Literal(ScalarType(Integer), 0))),
			),
			"relation": Relation("creator"),
		},
	}
}

func runInput(t *testing.T, data fixture, run runFixture) (context.Context, Evaluation, func() (int, int)) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	if run.Cancelled {
		cancel()
	}
	now := time.UnixMilli(data.NowMillis + run.ClockOffset)
	var actorReads, authorityReads int
	input := Evaluation{
		Scope: data.Scope, Actor: data.Subjects.Actor, Authority: data.Subjects.Authority,
		Initiator: &data.Subjects.Initiator, Attributes: run.Attributes,
		Now: func() time.Time { return now },
		Resolvers: map[string]AttributeResolver{
			"actor.limit": func(c context.Context, request Lookup) (Observation, error) {
				actorReads++
				if c != ctx || request.Actor != data.Subjects.Actor || request.Authority != data.Subjects.Authority ||
					request.Initiator == nil || *request.Initiator != data.Subjects.Initiator || request.NowMillis != now.UnixMilli() ||
					request.Scope != data.Scope || request.Subject != data.Subjects.Actor || request.SubjectKind != Actor {
					t.Error("actor resolver received different binding or context")
				}
				value := Observation{Value: run.ActorLimit}
				if run.ObservedOffset != nil {
					observed := now.Add(time.Duration(*run.ObservedOffset) * time.Millisecond)
					value.ObservedAt = &observed
				}
				return value, nil
			},
			"authority.limit": func(_ context.Context, request Lookup) (Observation, error) {
				authorityReads++
				if request.Subject != data.Subjects.Authority || request.SubjectKind != Authority {
					t.Error("authority resolver received different subject")
				}
				return Observation{Value: run.AuthorityLimit}, nil
			},
		},
		Check: func(_ context.Context, request CheckRequest) (bool, error) {
			if run.CheckError != "" {
				return false, contract.NewError(contract.Code(run.CheckError), "")
			}
			historical := request.Kind == RelationCheck && run.Action == "approve"
			subject, subjectKind := data.Subjects.Authority, Authority
			if historical || request.Kind == RoleCheck {
				subject, subjectKind = data.Subjects.Actor, Actor
			}
			if request.Historical != historical || request.Subject != subject ||
				request.SubjectKind != subjectKind || request.Scope != data.Scope {
				t.Error("check got a different scope or subject")
			}
			return request.Kind != RelationCheck || run.Creator, nil
		},
	}
	if run.NoInitiator {
		input.Initiator = nil
	}
	return ctx, input, func() (int, int) { return actorReads, authorityReads }
}

func TestPortablePolicy(t *testing.T) {
	var data fixture
	if err := json.Unmarshal(readFixture(t, "portable-policy.json"), &data); err != nil {
		t.Fatal(err)
	}
	fromJSON, err := ParseJSON([]byte(data.Source), data.Declarations)
	if err != nil {
		t.Fatal("compile JSON", err)
	}
	fromYAML, err := ParseYAML(readFixture(t, "portable-policy.yaml"), data.Declarations)
	if err != nil {
		t.Fatal("compile YAML", err)
	}
	fromBuilder, err := Compile(nativeDocument(), data.Declarations)
	if err != nil {
		t.Fatal("compile Go builder", err)
	}

	for name, model := range map[string]*Compiled{"JSON": fromJSON, "YAML": fromYAML, "builder": fromBuilder} {
		t.Run(name, func(t *testing.T) {
			if model.Digest() != data.Digest || model.CanonicalJSON() != fromJSON.CanonicalJSON() {
				t.Errorf("canonical policy has digest %s, want %s", model.Digest(), data.Digest)
			}
			reloaded, err := ParseJSON([]byte(model.CanonicalJSON()), data.Declarations)
			if err != nil || reloaded.Digest() != model.Digest() || !model.HasAction("approve") || model.HasAction("unknown") {
				t.Fatalf("compiled policy does not reload, %v", err)
			}
			for _, run := range data.Runs {
				t.Run(run.Name, func(t *testing.T) {
					ctx, input, reads := runInput(t, data, run)
					answer, err := model.EvaluateBound(ctx, run.Action, input)
					if run.Error != "" {
						if answer.Allowed || !errors.Is(err, contract.NewError(contract.Code(run.Error), "")) {
							t.Fatalf("got %+v, %v, want %s", answer, err, run.Error)
						}
						return
					}
					if err != nil || answer.Allowed != run.Allowed {
						t.Fatalf("decision %+v, %v, expected %v", answer, err, run.Allowed)
					}
					if run.BindingDigest != "" && answer.BindingDigest != run.BindingDigest {
						t.Errorf("binding %s, want %s", answer.BindingDigest, run.BindingDigest)
					}
					if run.Action == "approve" {
						actorReads, authorityReads := reads()
						if actorReads != 1 || authorityReads != 1 {
							t.Errorf("read counts were actor=%d authority=%d", actorReads, authorityReads)
						}
					}
				})
			}
		})
	}

	for _, input := range data.InvalidJSON {
		if _, err := ParseJSON([]byte(input), data.Declarations); !errors.Is(err, contract.ErrInvalidArgument) {
			t.Errorf("invalid JSON returned %v for %s", err, input)
		}
	}
	for _, input := range data.InvalidYAML {
		if _, err := ParseYAML([]byte(input), data.Declarations); !errors.Is(err, contract.ErrInvalidArgument) {
			t.Errorf("invalid YAML returned %v for %s", err, input)
		}
	}

	initial := data.Runs[0]
	ctx, input, _ := runInput(t, data, initial)
	first, err := fromBuilder.EvaluateBound(ctx, initial.Action, input)
	if err != nil || !first.Allowed {
		t.Fatalf("first evaluation is %+v, %v", first, err)
	}
	initial.ClockOffset++
	ctx, input, _ = runInput(t, data, initial)
	refreshed, err := fromBuilder.EvaluateBound(ctx, initial.Action, input)
	if err != nil || !refreshed.Allowed || first.BindingDigest != refreshed.BindingDigest {
		t.Fatalf("refresh changed binding: %+v, %v", refreshed, err)
	}
	changed := data.Runs[2]
	ctx, input, _ = runInput(t, data, changed)
	last, err := fromBuilder.EvaluateBound(ctx, changed.Action, input)
	if err != nil || !last.Allowed || last.BindingDigest == first.BindingDigest {
		t.Fatalf("changed fact did not update binding: %+v, %v", last, err)
	}
}

func TestNativeCompilerRefusesCyclesAndMismatchedTypedBuilders(t *testing.T) {
	declared := Declarations{Actions: []string{"relation"}}
	node := object{}
	node["not"] = node
	for _, expression := range []Expression{
		{node},
		Equal(ResourceAttributes.Duration("amount"), Literal(ScalarType(Duration), "1ms")),
	} {
		doc := nativeDocument()
		doc.Permissions = map[string]Expression{"relation": expression}
		if _, err := Compile(doc, declared); !errors.Is(err, contract.ErrInvalidArgument) {
			t.Errorf("invalid native policy returned %v", err)
		}
	}
}

func TestCancellationDuringNegatedPortCall(t *testing.T) {
	compiled, err := Compile(Document{
		SchemaVersion: 1,
		Permissions:   map[string]Expression{"read": Not(Relation("creator"))},
	}, Declarations{Actions: []string{"read"}, Relations: []string{"creator"}})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	subject := Subject{Kind: "agent", ID: "executor"}
	allowed, err := compiled.Evaluate(ctx, "read", Evaluation{
		Scope: Scope{ProductID: "ledger", Environment: "test", WorkspaceID: "west", ResourceType: "expense", ResourceID: "ex_42"},
		Actor: subject, Authority: subject,
		Check: func(ctx context.Context, _ CheckRequest) (bool, error) {
			cancel()
			return false, ctx.Err()
		},
	})
	if allowed || !errors.Is(err, contract.ErrCancelled) {
		t.Fatalf("cancelled exclusion returned %v, %v", allowed, err)
	}
}
