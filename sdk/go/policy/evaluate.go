package policy

import (
	"context"
	"errors"
	"maps"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

type Scope struct {
	ProductID           string `json:"productId"`
	Environment         string `json:"environment"`
	WorkspaceID         string `json:"workspaceId"`
	ResourceType        string `json:"resourceType,omitempty"`
	ResourceID          string `json:"resourceId,omitempty"`
	ResourceIncarnation string `json:"resourceIncarnation,omitempty"`
}

type Subject struct {
	Kind string `json:"kind"`
	ID   string `json:"id"`
}

type CheckRequest struct {
	Kind        CheckKind
	Name        string
	SubjectKind SubjectKind
	Subject     Subject
	Scope       Scope
	Historical  bool
}

type Lookup struct {
	Path        string
	Scope       Scope
	SubjectKind SubjectKind
	Subject     Subject
	Actor       Subject
	Authority   Subject
	Initiator   *Subject
	NowMillis   int64
}

type Observation struct {
	Value      any
	ObservedAt *time.Time
}

type AttributeResolver func(context.Context, Lookup) (Observation, error)

type Evaluation struct {
	Scope      Scope
	Actor      Subject
	Authority  Subject
	Initiator  *Subject
	Attributes map[string]any
	Resolvers  map[string]AttributeResolver
	Check      func(context.Context, CheckRequest) (bool, error)
	Now        func() time.Time
}

type Decision struct {
	Allowed       bool
	BindingDigest string
}

type evaluator struct {
	input     Evaluation
	nowMillis int64
	declared  map[string]attribute
	explicit  object
	resolved  object
	checks    map[string]bool
}

func validID(value string) bool {
	return value != "" && utf8.ValidString(value) && !strings.ContainsRune(value, 0)
}

func validScope(s Scope) bool {
	return validID(s.ProductID) && validID(s.Environment) && validID(s.WorkspaceID) &&
		((s.ResourceType == "" && s.ResourceID == "") || (validID(s.ResourceType) && validID(s.ResourceID))) &&
		(s.ResourceIncarnation == "" || (validID(s.ResourceIncarnation) && s.ResourceID != ""))
}

func validIdentity(s Subject) bool {
	return (s.Kind == "human" || s.Kind == "agent") && validID(s.ID)
}

func cloneSubject(subject *Subject) *Subject {
	if subject == nil {
		return nil
	}
	copy := *subject
	return &copy
}

func millis(value time.Time) (int64, bool) {
	seconds := value.Unix()
	if seconds < -safeMax/1000-1 || seconds > safeMax/1000 {
		return 0, false
	}
	return safeInteger(value.UnixMilli())
}

func evaluation(input Evaluation, declarations map[string]attribute) (*evaluator, error) {
	if !validScope(input.Scope) {
		return nil, contract.ErrInvalidArgument
	}
	input.Initiator = cloneSubject(input.Initiator)
	if !validIdentity(input.Actor) || !validIdentity(input.Authority) ||
		(input.Initiator != nil && !validIdentity(*input.Initiator)) {
		return nil, contract.ErrForbidden
	}
	explicit := make(object, len(input.Attributes))
	for path, value := range input.Attributes {
		declaration, exists := declarations[path]
		if !exists || declaration.source != PerCall {
			return nil, contract.ErrInvalidArgument
		}
		normalized, valid := normalize(declaration.kind, value, false)
		if !valid {
			return nil, contract.ErrInvalidArgument
		}
		explicit[path] = normalized
	}
	input.Attributes = nil
	input.Resolvers = maps.Clone(input.Resolvers)
	now := input.Now
	if now == nil {
		now = time.Now
	}
	nowMillis, ok := millis(now())
	if !ok {
		return nil, contract.ErrUnavailable
	}
	return &evaluator{input, nowMillis, declarations, explicit, make(object), make(map[string]bool)}, nil
}

func (e *evaluator) subject(kind SubjectKind) (Subject, error) {
	switch kind {
	case Actor:
		return e.input.Actor, nil
	case Authority:
		return e.input.Authority, nil
	case Initiator:
		if e.input.Initiator != nil {
			return *e.input.Initiator, nil
		}
	}
	return Subject{}, contract.ErrForbidden
}

func dependencyError(ctx context.Context, err error) error {
	if cancelled := contract.CheckCancellation(ctx); cancelled != nil {
		return cancelled
	}
	if err == nil {
		return nil
	}
	switch {
	case errors.Is(err, context.Canceled):
		return contract.ErrCancelled
	case errors.Is(err, context.DeadlineExceeded):
		return contract.ErrDeadlineExceeded
	}
	var domain *contract.Error
	if errors.As(err, &domain) {
		return contract.NewError(domain.Code, domain.OperationID)
	}
	return contract.ErrUnavailable
}

func (e *evaluator) lookup(ctx context.Context, path string, declaration attribute, selector SubjectKind, subject Subject) (any, error) {
	resolver := e.input.Resolvers[path]
	if resolver == nil {
		return nil, contract.ErrUnavailable
	}
	input := Lookup{
		Path: path, Scope: e.input.Scope, SubjectKind: selector, Subject: subject,
		Actor: e.input.Actor, Authority: e.input.Authority, Initiator: cloneSubject(e.input.Initiator),
		NowMillis: e.nowMillis,
	}
	if err := contract.CheckCancellation(ctx); err != nil {
		return nil, err
	}
	observation, err := resolver(ctx, input)
	if err = dependencyError(ctx, err); err != nil {
		return nil, err
	}
	if observation.ObservedAt != nil {
		observed, valid := millis(*observation.ObservedAt)
		if !valid || observed > e.nowMillis || (declaration.maxAge != nil && e.nowMillis-observed > *declaration.maxAge) {
			return nil, contract.ErrUnavailable
		}
	} else if declaration.maxAge != nil {
		return nil, contract.ErrUnavailable
	}
	value, valid := normalize(declaration.kind, observation.Value, false)
	if !valid {
		return nil, contract.ErrUnavailable
	}
	return value, nil
}

func (e *evaluator) fact(ctx context.Context, path string) (any, error) {
	if value, ok := e.resolved[path]; ok {
		return value, nil
	}
	prefix, _, _ := strings.Cut(path, ".")
	selector := SubjectKind(prefix)
	var subject Subject
	if validSubject(selector) {
		var err error
		subject, err = e.subject(selector)
		if err != nil {
			return nil, err
		}
	} else {
		selector = ""
	}
	if prefix == "resource" && e.input.Scope.ResourceID == "" {
		return nil, contract.ErrForbidden
	}
	declaration := e.declared[path]
	if declaration.source == PerCall {
		value, ok := e.explicit[path]
		if !ok {
			return nil, contract.ErrForbidden
		}
		e.resolved[path] = value
		return value, nil
	}
	value, err := e.lookup(ctx, path, declaration, selector, subject)
	if err != nil {
		return nil, err
	}
	e.resolved[path] = value
	return value, nil
}

func (e *evaluator) check(ctx context.Context, predicate predicate) (bool, error) {
	key := canonical(object{
		"kind": string(predicate.kind), "name": predicate.name,
		"subjectKind": string(predicate.subject), "historical": predicate.historical,
	})
	if result, ok := e.checks[key]; ok {
		return result, nil
	}
	subject, err := e.subject(predicate.subject)
	if err != nil {
		return false, err
	}
	if predicate.kind == RelationCheck && e.input.Scope.ResourceID == "" {
		return false, contract.ErrForbidden
	}
	if e.input.Check == nil {
		return false, contract.ErrUnavailable
	}
	if err := contract.CheckCancellation(ctx); err != nil {
		return false, err
	}
	result, err := e.input.Check(ctx, CheckRequest{
		Kind: predicate.kind, Name: predicate.name, SubjectKind: predicate.subject,
		Subject: subject, Scope: e.input.Scope, Historical: predicate.historical,
	})
	if err = dependencyError(ctx, err); err != nil {
		return false, err
	}
	e.checks[key] = result
	return result, nil
}

func (e *evaluator) operand(ctx context.Context, node *operand) (any, error) {
	switch node.kind {
	case "attribute":
		return e.fact(ctx, node.path)
	case "literal":
		return node.value, nil
	case "now":
		return e.nowMillis, nil
	default:
		left, err := e.operand(ctx, node.left)
		if err != nil {
			return nil, err
		}
		right, err := e.operand(ctx, node.right)
		if err != nil {
			return nil, err
		}
		return addDeadline(left.(int64), right.(int64))
	}
}

func (e *evaluator) visit(ctx context.Context, node *rule) (bool, error) {
	if err := contract.CheckCancellation(ctx); err != nil {
		return false, err
	}
	switch node.kind {
	case "allOf", "anyOf":
		results := make([]bool, len(node.children))
		// Errors in any branch block this decision. Do not Boolean-short-circuit lookups.
		for i, child := range node.children {
			var err error
			results[i], err = e.visit(ctx, child)
			if err != nil {
				return false, err
			}
		}
		if node.kind == "allOf" {
			return !slices.Contains(results, false), nil
		}
		return slices.Contains(results, true), nil
	case "not":
		value, err := e.visit(ctx, node.children[0])
		return err == nil && !value, err
	case "unexpired":
		value, err := e.operand(ctx, node.left)
		return err == nil && e.nowMillis < value.(int64), err
	case "check":
		return e.check(ctx, node.check)
	}
	left, err := e.operand(ctx, node.left)
	if err != nil {
		return false, err
	}
	right, err := e.operand(ctx, node.right)
	if err != nil {
		return false, err
	}
	switch node.kind {
	case "equal":
		return canonical(left) == canonical(right), nil
	case "in":
		return slices.Contains(right.([]any), left), nil
	case "lessThan":
		return left.(int64) < right.(int64), nil
	case "lessThanOrEqual":
		return left.(int64) <= right.(int64), nil
	case "greaterThan":
		return left.(int64) > right.(int64), nil
	case "greaterThanOrEqual":
		return left.(int64) >= right.(int64), nil
	default:
		return false, contract.ErrInvalidArgument
	}
}

func (c *Compiled) evaluate(ctx context.Context, action string, input Evaluation, bind bool) (Decision, error) {
	node, err := getRule(c, action)
	if err != nil {
		return Decision{}, err
	}
	if ctx == nil {
		return Decision{}, contract.ErrInvalidArgument
	}
	if err := contract.CheckCancellation(ctx); err != nil {
		return Decision{}, err
	}
	e, err := evaluation(input, c.attributes)
	if err != nil {
		return Decision{}, err
	}
	allowed, err := e.visit(ctx, node)
	if err != nil {
		return Decision{}, err
	}
	if err := contract.CheckCancellation(ctx); err != nil {
		return Decision{}, err
	}
	result := Decision{Allowed: allowed}
	if bind {
		data := object{
			"action": action, "allowed": allowed, "scope": scopeObject(e.input.Scope),
			"actor": subjectObject(e.input.Actor), "authority": subjectObject(e.input.Authority),
			"policyDigest": c.digest, "attributes": e.resolved, "checks": e.checks,
		}
		if e.input.Initiator != nil {
			data["initiator"] = subjectObject(*e.input.Initiator)
		}
		result.BindingDigest = digest(canonical(data))
	}
	return result, nil
}

func subjectObject(subject Subject) object {
	return object{"kind": subject.Kind, "id": subject.ID}
}

func scopeObject(scope Scope) object {
	data := object{"productId": scope.ProductID, "environment": scope.Environment, "workspaceId": scope.WorkspaceID}
	if scope.ResourceID != "" {
		data["resourceId"] = scope.ResourceID
		data["resourceType"] = scope.ResourceType
	}
	if scope.ResourceIncarnation != "" {
		data["resourceIncarnation"] = scope.ResourceIncarnation
	}
	return data
}

func (c *Compiled) Evaluate(ctx context.Context, action string, input Evaluation) (bool, error) {
	result, err := c.evaluate(ctx, action, input, false)
	return result.Allowed, err
}

// EvaluateBound additionally fingerprints the checked facts for trusted effect rechecks.
func (c *Compiled) EvaluateBound(ctx context.Context, action string, input Evaluation) (Decision, error) {
	return c.evaluate(ctx, action, input, true)
}
