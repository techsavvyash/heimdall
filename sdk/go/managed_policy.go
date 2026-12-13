package heimdall

import (
	"context"
	"database/sql"
	"errors"
	"maps"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
	"github.com/techsavvyash/heimdall/sdk/go/internal/postgres"
	"github.com/techsavvyash/heimdall/sdk/go/internal/resourcepolicy"
	"github.com/techsavvyash/heimdall/sdk/go/internal/resources"
	"github.com/techsavvyash/heimdall/sdk/go/policy"
)

type managedPolicyRegistry struct {
	active              map[string]managedPolicy
	productID, combined string
}

type managedPolicy struct {
	digest   string
	actions  map[string]struct{}
	evaluate func(context.Context, string, policy.Evaluation) (policy.Decision, error)
}

func (r *managedPolicyRegistry) combinedDigest() string { return r.combined }

func (r *managedPolicyRegistry) selected(kind, action string) (managedPolicy, bool) {
	if r == nil {
		return managedPolicy{}, false
	}
	active := r.active[kind]
	_, known := active.actions[action]
	return active, known
}

func (r *managedPolicyRegistry) digest(kind, action string) string {
	active, known := r.selected(kind, action)
	if !known {
		return ""
	}
	return active.digest
}

func manifestRule(alternatives [][]string) (policy.Expression, error) {
	// Match the ordering and grouping of the pinned v1 graph model.
	groups := make([]string, len(alternatives))
	for i, terms := range alternatives {
		groups[i] = strings.Join(slices.Sorted(slices.Values(terms)), ",")
	}
	slices.Sort(groups)
	compiled := make([]policy.Expression, len(groups))
	for i, group := range groups {
		parts := strings.Split(group, ",")
		terms := make([]policy.Expression, len(parts))
		for j, term := range parts {
			switch name, ok := strings.CutPrefix(term, "workspace:"); {
			case ok:
				terms[j] = policy.Workspace(name)
			case strings.HasPrefix(term, "relation:"):
				terms[j] = policy.Relation(strings.TrimPrefix(term, "relation:"))
			default:
				return policy.Expression{}, ErrInvalidArgument
			}
		}
		compiled[i] = policy.AllOf(terms...)
	}
	return policy.AnyOf(compiled...), nil
}

// Capture policy documents and resolver references before runtime I/O.
func captureManagedPolicies(manifest contract.Manifest, overrides map[string]resourcepolicy.Options) (*managedPolicyRegistry, error) {
	configured, err := resourcepolicy.New(manifest, overrides)
	if err != nil {
		return nil, err
	}
	result := &managedPolicyRegistry{productID: manifest.ProductID, active: make(map[string]managedPolicy, len(manifest.Resources))}
	kinds := slices.Sorted(maps.Keys(manifest.Resources))
	roles := slices.Sorted(maps.Keys(manifest.Roles))
	policies := make([]any, 0, len(kinds))
	for _, kind := range kinds {
		spec := manifest.Resources[kind]
		rules := make(map[string]policy.Expression, len(spec.Permissions))
		actions := make(map[string]struct{}, len(spec.Permissions))
		for action, alternatives := range spec.Permissions {
			rule, err := manifestRule(alternatives)
			if err != nil {
				return nil, err
			}
			rules[action] = rule
			actions[action] = struct{}{}
		}
		fallback, err := policy.Compile(policy.Document{SchemaVersion: 1, Permissions: rules}, policy.Declarations{
			Actions: slices.Sorted(maps.Keys(spec.Permissions)), WorkspacePermissions: manifest.Permissions,
			Roles: roles, Relations: slices.Sorted(maps.Keys(spec.Relations)),
		})
		if err != nil {
			return nil, err
		}
		selected := managedPolicy{
			digest: fallback.Digest(), actions: actions, evaluate: fallback.EvaluateBound,
		}
		if explicit := configured.For(kind); explicit != nil {
			selected.digest = explicit.Digest()
			selected.evaluate = func(ctx context.Context, action string, input policy.Evaluation) (policy.Decision, error) {
				result, err := explicit.Evaluate(ctx, action, input)
				return result.Decision, err
			}
		}
		result.active[kind] = selected
		policies = append(policies, []any{kind, selected.digest})
	}
	result.combined, err = contract.AuditDigest(map[string]any{
		"domain": "heimdall.managed-policy.registry.v1", "policies": policies,
	})
	if err != nil {
		return nil, err
	}
	return result, nil
}

type managedPolicyScope struct{ ProductID, Environment, Issuer string }

type managedPolicyResources interface {
	evaluate(context.Context, resources.ResourceRef, func(resources.Consult) (bool, error)) (bool, error)
	resolve(context.Context, string, string, string) (*resources.ResourceRef, error)
}

type managedPolicyModel interface {
	Check(context.Context, string, string, string) (bool, error)
	CheckRole(context.Context, string, string, string) (bool, error)
	CheckMembership(context.Context, string, string) (bool, error)
}

type managedPolicyOptions struct {
	scope     managedPolicyScope
	resources managedPolicyResources
	db        *sql.DB
	model     managedPolicyModel
	allows    func(context.Context, string) (bool, error)
}

type managedPolicyTarget struct{ ID, Incarnation string }

type managedPolicySubjects struct {
	Actor, Authority policy.Subject
	Initiator        *policy.Subject
}

type managedPolicyDecision struct {
	Allowed                                  bool
	PolicyDigest, BindingDigest, Incarnation string
}

type readManagedGeneration func(context.Context, contract.WorkspaceScope, string) (int64, error)

type managedPolicyEvaluator struct {
	registry   *managedPolicyRegistry
	scope      managedPolicyScope
	resources  managedPolicyResources
	model      managedPolicyModel
	allows     func(context.Context, string) (bool, error)
	generation readManagedGeneration
}

func newManagedPolicyEvaluator(registry *managedPolicyRegistry, options managedPolicyOptions) (*managedPolicyEvaluator, error) {
	db := options.db
	if db == nil {
		return nil, ErrInvalidArgument
	}
	return bindManagedPolicyEvaluator(registry, options, func(ctx context.Context, scope contract.WorkspaceScope, user string) (int64, error) {
		return postgres.ReadMembershipGeneration(ctx, db, scope, user)
	})
}

func bindManagedPolicyEvaluator(registry *managedPolicyRegistry, options managedPolicyOptions, generation readManagedGeneration) (*managedPolicyEvaluator, error) {
	scope := options.scope
	if registry == nil || registry.productID != scope.ProductID || options.resources == nil || options.model == nil || options.allows == nil || generation == nil ||
		!tenantID.MatchString(scope.ProductID) || len(scope.ProductID) > 64 ||
		!tenantID.MatchString(scope.Environment) || len(scope.Environment) > 64 || strings.ContainsRune(scope.Issuer, 0) {
		return nil, ErrInvalidArgument
	}
	if _, err := contract.EncodeIdentity(scope.Issuer, "configured"); err != nil {
		return nil, err
	}
	return &managedPolicyEvaluator{registry, scope, options.resources, options.model, options.allows, generation}, nil
}

func (p *managedPolicyEvaluator) digest(kind, action string) string {
	return p.registry.digest(kind, action)
}

var (
	managedResourceKind = regexp.MustCompile(`^[a-z][a-z0-9_]{0,47}$`)
	managedAgentSubject = regexp.MustCompile(`^heimdall_agent_[a-f0-9]{32}$`)
)

const managedPolicyMaxInteger = 9007199254740991

type managedPolicyMember struct {
	subject policy.Subject
	user    string
}

var managedPolicySelection = []policy.SubjectKind{policy.Actor, policy.Authority, policy.Initiator}

func (p *managedPolicyEvaluator) captureSubjects(input managedPolicySubjects) (map[policy.SubjectKind]managedPolicyMember, error) {
	raw := map[policy.SubjectKind]policy.Subject{policy.Actor: input.Actor, policy.Authority: input.Authority}
	if input.Initiator != nil {
		raw[policy.Initiator] = *input.Initiator
	}
	members := make(map[policy.SubjectKind]managedPolicyMember, len(raw))
	for _, kind := range managedPolicySelection {
		subject, ok := raw[kind]
		if !ok {
			continue
		}
		if (subject.Kind != "human" && subject.Kind != "agent") || strings.ContainsRune(subject.ID, 0) ||
			(subject.Kind == "agent" && !managedAgentSubject.MatchString(subject.ID)) ||
			(subject.Kind == "human" && strings.HasPrefix(subject.ID, "heimdall_agent_")) {
			return nil, ErrUnauthenticated
		}
		user, err := contract.EncodeIdentity(p.scope.Issuer, subject.ID)
		if err != nil {
			return nil, ErrUnauthenticated
		}
		members[kind] = managedPolicyMember{subject: subject, user: user}
	}
	return members, nil
}

// Portable policy accepts scalars and homogeneous collections of supported scalars.
func managedPolicyAttributes(input map[string]any) map[string]any {
	snapshot := maps.Clone(input)
	for name, value := range snapshot {
		switch values := value.(type) {
		case []any:
			snapshot[name] = slices.Clone(values)
		case []string:
			snapshot[name] = slices.Clone(values)
		case []bool:
			snapshot[name] = slices.Clone(values)
		case []int:
			snapshot[name] = slices.Clone(values)
		case []int64:
			snapshot[name] = slices.Clone(values)
		case []float64:
			snapshot[name] = slices.Clone(values)
		}
	}
	return snapshot
}

func managedPolicyRead[T any](ctx context.Context, read func() (T, error)) (T, error) {
	var zero T
	if err := contract.CheckCancellation(ctx); err != nil {
		return zero, err
	}
	value, err := read()
	if cancelled := contract.CheckCancellation(ctx); cancelled != nil {
		return zero, cancelled
	}
	if err == nil {
		return value, nil
	}
	var coded *contract.Error
	switch {
	case errors.Is(err, context.Canceled):
		return zero, ErrCancelled
	case errors.Is(err, context.DeadlineExceeded):
		return zero, ErrDeadlineExceeded
	case errors.As(err, &coded) && coded != nil:
		return zero, contract.NewError(coded.Code, coded.OperationID)
	default:
		return zero, ErrUnavailable
	}
}

func (p *managedPolicyEvaluator) readMember(ctx context.Context, scope contract.WorkspaceScope, user string) (int64, error) {
	current, err := managedPolicyRead(ctx, func() (int64, error) {
		return p.generation(ctx, scope, user)
	})
	if err != nil || current == 0 {
		return 0, err
	}
	if current < 0 || current > managedPolicyMaxInteger {
		return 0, ErrUnavailable
	}
	present, err := managedPolicyRead(ctx, func() (bool, error) {
		return p.model.CheckMembership(ctx, user, scope.WorkspaceID)
	})
	if err != nil || !present {
		return 0, err
	}
	return current, nil
}

func (p *managedPolicyEvaluator) evaluate(
	ctx context.Context, workspaceID, kind string, target managedPolicyTarget, action string,
	subjects managedPolicySubjects, attrs map[string]any,
) (managedPolicyDecision, error) {
	if p == nil || ctx == nil || !tenantID.MatchString(workspaceID) || !managedResourceKind.MatchString(kind) ||
		(target.ID == "" && target.Incarnation == "") ||
		(target.ID != "" && !tenantID.MatchString(target.ID)) ||
		(target.Incarnation != "" && !tenantID.MatchString(target.Incarnation)) {
		return managedPolicyDecision{}, ErrInvalidArgument
	}
	active, known := p.registry.selected(kind, action)
	if !known {
		return managedPolicyDecision{}, ErrInvalidArgument
	}
	members, err := p.captureSubjects(subjects)
	denied := managedPolicyDecision{PolicyDigest: active.digest}
	if err != nil {
		return denied, err
	}
	attributes := managedPolicyAttributes(attrs)
	allowed, err := managedPolicyRead(ctx, func() (bool, error) { return p.allows(ctx, workspaceID) })
	if err != nil || !allowed {
		return denied, err
	}
	scope := contract.WorkspaceScope{ProductID: p.scope.ProductID, Environment: p.scope.Environment, WorkspaceID: workspaceID}
	generations := make(map[string]int64, len(members))
	users := make([]string, 0, len(members))
	for _, selector := range managedPolicySelection {
		member, found := members[selector]
		if !found {
			continue
		}
		if _, found := generations[member.user]; found {
			continue
		}
		current, err := p.readMember(ctx, scope, member.user)
		if current == 0 || err != nil {
			return denied, err
		}
		generations[member.user] = current
		users = append(users, member.user)
	}
	ref := resources.ResourceRef{WorkspaceID: workspaceID, Type: kind, ID: target.ID}
	if target.ID == "" {
		current, err := managedPolicyRead(ctx, func() (*resources.ResourceRef, error) {
			return p.resources.resolve(ctx, workspaceID, kind, target.Incarnation)
		})
		if err != nil || current == nil {
			return denied, err
		}
		if current.WorkspaceID != workspaceID || current.Type != kind || !tenantID.MatchString(current.ID) {
			return denied, ErrUnavailable
		}
		ref = *current
	}

	decision := denied
	allowed, err = managedPolicyRead(ctx, func() (bool, error) {
		return p.resources.evaluate(ctx, ref, func(consult resources.Consult) (bool, error) {
			actual := consult.Resource
			if actual.ResourceRef != ref || !tenantID.MatchString(actual.Incarnation) ||
				consult.NowMillis < 0 || consult.NowMillis > managedPolicyMaxInteger {
				return false, ErrUnavailable
			}
			if target.Incarnation != "" && actual.Incarnation != target.Incarnation {
				return false, nil
			}
			input := policy.Evaluation{
				Scope: policy.Scope{
					ProductID: scope.ProductID, Environment: scope.Environment, WorkspaceID: workspaceID,
					ResourceType: kind, ResourceID: ref.ID, ResourceIncarnation: actual.Incarnation,
				},
				Actor: members[policy.Actor].subject, Authority: members[policy.Authority].subject, Attributes: attributes,
				Now: func() time.Time { return time.UnixMilli(consult.NowMillis) },
				Check: func(ctx context.Context, check policy.CheckRequest) (bool, error) {
					member, found := members[check.SubjectKind]
					if !found || member.subject != check.Subject {
						return false, ErrUnavailable
					}
					switch check.Kind {
					case policy.WorkspaceCheck:
						return p.model.Check(ctx, member.user, workspaceID, check.Name)
					case policy.RoleCheck:
						return p.model.CheckRole(ctx, member.user, workspaceID, check.Name)
					case policy.RelationCheck:
						// Only explicitly recorded creator history survives a new membership generation.
						return consult.Relation(check.Name, member.user, generations[member.user],
							check.Historical && consult.CreatorRelation == check.Name)
					default:
						return false, ErrUnavailable
					}
				},
			}
			if initiator, ok := members[policy.Initiator]; ok {
				input.Initiator = &initiator.subject
			}
			resolved, err := active.evaluate(ctx, action, input)
			if err != nil {
				return false, err
			}
			if resolved.Allowed {
				for _, user := range users {
					current, err := p.readMember(ctx, scope, user)
					if err != nil || current != generations[user] {
						return false, err
					}
				}
			}
			memberships := make(map[string]any, len(members))
			for selector, member := range members {
				memberships[string(selector)] = float64(generations[member.user])
			}
			binding, err := contract.AuditDigest(map[string]any{
				"domain": "heimdall.managed-policy.binding.v1", "binding": resolved.BindingDigest, "memberships": memberships,
			})
			if err != nil {
				return false, err
			}
			decision = managedPolicyDecision{
				Allowed: resolved.Allowed, PolicyDigest: active.digest, BindingDigest: binding, Incarnation: actual.Incarnation,
			}
			return resolved.Allowed, nil
		})
	})
	if err != nil || (!allowed && decision.Allowed) {
		return denied, err
	}
	if allowed && !decision.Allowed {
		return denied, ErrUnavailable
	}
	return decision, nil
}
