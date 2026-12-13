package main

import (
	"context"
	"encoding/json"
	"errors"
	"regexp"
	"time"

	h "github.com/techsavvyash/heimdall/sdk/go"
	"github.com/techsavvyash/heimdall/sdk/go/policy"
)

const policyInstant = "2026-12-12T00:00:00.000Z"

var contractTimestamp = regexp.MustCompile(`2026-12-12T00:00:00(?:\.\d+)?Z`)

func authoredPolicy(timestamp string) policy.Document {
	integer := policy.ScalarType(policy.Integer)
	amount := policy.ResourceAttributes.Integer("amount")
	limit := policy.ActorAttributes.Integer("limit")
	workspace := policy.Workspace("expense.approve")
	return policy.Document{
		SchemaVersion: 1,
		Attributes: map[string]policy.AttributeDeclaration{
			"actor.limit":        {Type: integer, Source: policy.Resolver, MaxAge: "2000ms"},
			"authority.limit":    {Type: integer, Source: policy.Resolver},
			"actor.label":        {Type: policy.ScalarType(policy.String), Source: policy.PerCall},
			"initiator.approved": {Type: policy.ScalarType(policy.Boolean), Source: policy.PerCall},
			"resource.amount":    {Type: integer, Source: policy.PerCall},
			"workspace.span":     {Type: policy.ScalarType(policy.Duration), Source: policy.PerCall},
		},
		Permissions: map[string]policy.Expression{
			"approve": policy.AllOf(
				workspace,
				policy.Role("reviewer", policy.Actor),
				policy.Not(policy.Relation("creator")),
				policy.LessThanOrEqual(amount, limit),
				policy.LessThanOrEqual(amount, limit),
				policy.GreaterThan(policy.AuthorityAttributes.Integer("limit"), limit),
				policy.InSet(policy.ActorAttributes.String("label"), policy.Literal(policy.SetType(policy.String), []string{"\u2028", "editor", "é", "🙂", "é", "<", "é"})),
			),
			"bounds": policy.AllOf(
				policy.GreaterThanOrEqual(amount, policy.Literal(integer, -9007199254740991)),
				policy.LessThanOrEqual(amount, policy.Literal(integer, 9007199254740991)),
			),
			"expiry": policy.Unexpired(policy.Deadline(
				policy.Literal(policy.ScalarType(policy.Timestamp), timestamp),
				policy.Literal(policy.ScalarType(policy.Duration), "1s"),
			)),
			"expiry_dynamic": policy.Unexpired(policy.Deadline(policy.Now(), policy.WorkspaceAttributes.Duration("span"))),
			"initiated":      policy.Equal(policy.InitiatorAttributes.Boolean("approved"), policy.Literal(policy.ScalarType(policy.Boolean), true)),
			"negation":       policy.AnyOf(workspace, policy.Not(policy.Equal(amount, policy.Literal(integer, 0)))),
			"relation":       policy.Relation("creator"),
		},
	}
}

type policySample struct {
	Name, Action, CheckError        string
	Attributes                      map[string]any
	ActorLimit, AuthorityLimit      any
	ObservedOffset                  *int64
	ClockOffset                     int64
	Creator, NoInitiator, Cancelled bool
}

type contractPolicyInput struct {
	Profile, Source string
	Declarations    policy.Declarations
	Scope           policy.Scope
	Subjects        struct{ Actor, Authority, Initiator policy.Subject }
	NowMillis       int64
	Runs            []policySample
}

func evaluateSample(ctx context.Context, model *policy.Compiled, input contractPolicyInput, sample policySample) (record, error) {
	clock := input.NowMillis + sample.ClockOffset
	now := time.UnixMilli(clock)
	result := record{"name": sample.Name, "clock": clock}
	checks, lookups := [][]any{}, [][]any{}
	evaluation := policy.Evaluation{
		Scope: input.Scope, Actor: input.Subjects.Actor, Authority: input.Subjects.Authority,
		Initiator: &input.Subjects.Initiator, Attributes: sample.Attributes,
		Now: func() time.Time { return now },
		Resolvers: map[string]policy.AttributeResolver{
			"actor.limit": func(_ context.Context, lookup policy.Lookup) (policy.Observation, error) {
				lookups = append(lookups, []any{lookup.SubjectKind, lookup.Subject.ID})
				observation := policy.Observation{Value: sample.ActorLimit}
				if sample.ObservedOffset != nil {
					at := now.Add(time.Duration(*sample.ObservedOffset) * time.Millisecond)
					observation.ObservedAt = &at
				}
				return observation, nil
			},
			"authority.limit": func(_ context.Context, lookup policy.Lookup) (policy.Observation, error) {
				lookups = append(lookups, []any{lookup.SubjectKind, lookup.Subject.ID})
				return policy.Observation{Value: sample.AuthorityLimit}, nil
			},
		},
		Check: func(_ context.Context, check policy.CheckRequest) (bool, error) {
			checks = append(checks, []any{check.Kind, check.SubjectKind, check.Subject.ID, check.Historical})
			if sample.CheckError != "" {
				return false, h.ErrDeadlineExceeded
			}
			return check.Kind != policy.RelationCheck || sample.Creator, nil
		},
	}
	if sample.NoInitiator {
		evaluation.Initiator = nil
	}
	if sample.Cancelled {
		child, cancel := context.WithCancel(ctx)
		cancel()
		ctx = child
	}
	decision, err := model.EvaluateBound(ctx, sample.Action, evaluation)
	if err == nil {
		result["allowed"], result["bindingDigest"] = decision.Allowed, decision.BindingDigest
	} else {
		var domain *h.Error
		if !errors.As(err, &domain) {
			return nil, err
		}
		result["error"] = domain.Error()
	}
	result["checks"], result["lookups"] = checks, lookups
	return result, nil
}

func policyContract(ctx context.Context, q request) (record, error) {
	var input contractPolicyInput
	if err := json.Unmarshal(q.Input, &input); err != nil {
		return nil, h.ErrInvalidArgument
	}
	compile := func(source, timestamp string) (*policy.Compiled, error) {
		switch input.Profile {
		case "go-builder":
			return policy.Compile(authoredPolicy(timestamp), input.Declarations)
		case "yaml":
			return policy.ParseYAML([]byte(source), input.Declarations)
		case "json", "ts-builder":
			return policy.ParseJSON([]byte(source), input.Declarations)
		default:
			return nil, h.ErrInvalidArgument
		}
	}
	model, err := compile(input.Source, policyInstant)
	if err != nil {
		return nil, err
	}
	result := record{"operationId": q.Key, "canonicalJSON": model.CanonicalJSON(), "digest": model.Digest()}
	if input.Runs == nil {
		return result, nil
	}
	samples := make([]record, 0, len(input.Runs))
	for _, sample := range input.Runs {
		observed, err := evaluateSample(ctx, model, input, sample)
		if err != nil {
			return nil, err
		}
		samples = append(samples, observed)
	}
	timestamps := []string{}
	for _, timestamp := range []string{"2026-12-12T00:00:00Z", "2026-12-12T00:00:00.0Z", policyInstant} {
		variant, err := compile(contractTimestamp.ReplaceAllString(input.Source, timestamp), timestamp)
		if err != nil {
			return nil, err
		}
		timestamps = append(timestamps, variant.Digest())
	}
	invalid := "2026-12-12T00:00:00.0000Z"
	_, err = compile(contractTimestamp.ReplaceAllString(input.Source, invalid), invalid)
	var domain *h.Error
	if errors.As(err, &domain) {
		result["timestampError"] = domain.Error()
	}
	result["samples"], result["timestamps"] = samples, timestamps
	return result, nil
}
