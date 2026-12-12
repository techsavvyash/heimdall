// Package policy authors and evaluates portable Heimdall policy expressions.
// Runtime callers must provide verified subjects and scoped, trusted check and lookup ports.
package policy

import (
	"crypto/sha256"
	"encoding/hex"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

type AttributeSource string

const (
	PerCall  AttributeSource = "perCall"
	Resolver AttributeSource = "resolver"
)

type AttributeDeclaration struct {
	Type   ValueType
	Source AttributeSource
	// MaxAge is an optional nonnegative millisecond count or explicit unit string.
	MaxAge any
}

type Document struct {
	SchemaVersion int
	Attributes    map[string]AttributeDeclaration
	Permissions   map[string]Expression
}

type Declarations struct {
	Actions              []string
	WorkspacePermissions []string
	Roles                []string
	Relations            []string
}

type SubjectKind string

const (
	Actor     SubjectKind = "actor"
	Authority SubjectKind = "authority"
	Initiator SubjectKind = "initiator"
)

type CheckKind string

const (
	WorkspaceCheck CheckKind = "workspace"
	RoleCheck      CheckKind = "role"
	RelationCheck  CheckKind = "relation"
)

type Expression struct{ node object }
type Operand struct{ node object }

type Compiled struct {
	digest     string
	canonical  string
	attributes map[string]attribute
	rules      map[string]*rule
}

func (c *Compiled) Digest() string        { return c.digest }
func (c *Compiled) CanonicalJSON() string { return c.canonical }

func (c *Compiled) HasAction(name string) bool {
	return c != nil && c.rules[name] != nil
}

func digest(input string) string {
	hash := sha256.Sum256([]byte(input))
	return hex.EncodeToString(hash[:])
}

func Compile(doc Document, declarations Declarations) (*Compiled, error) {
	attributes := make(object, len(doc.Attributes))
	for path, data := range doc.Attributes {
		attribute := object{"type": data.Type.author(), "source": string(data.Source)}
		if data.MaxAge != nil {
			attribute["maxAge"] = data.MaxAge
		}
		attributes[path] = attribute
	}
	permissions := make(object, len(doc.Permissions))
	for name, expression := range doc.Permissions {
		permissions[name] = expression.node
	}
	return compile(object{
		"schemaVersion": doc.SchemaVersion,
		"attributes":    attributes,
		"permissions":   permissions,
	}, declarations)
}

func ParseJSON(source []byte, declarations Declarations) (*Compiled, error) {
	data, err := readJSON(source)
	if err != nil {
		return nil, err
	}
	return compile(data, declarations)
}

func ParseYAML(source []byte, declarations Declarations) (*Compiled, error) {
	data, err := readYAML(source)
	if err != nil {
		return nil, err
	}
	return compile(data, declarations)
}

func group(operator string, expressions []Expression) Expression {
	nodes := make([]any, len(expressions))
	for i, expression := range expressions {
		nodes[i] = expression.node
	}
	return Expression{object{operator: nodes}}
}

func AllOf(expressions ...Expression) Expression { return group("allOf", expressions) }
func AnyOf(expressions ...Expression) Expression { return group("anyOf", expressions) }
func Not(expression Expression) Expression       { return Expression{object{"not": expression.node}} }

func Unexpired(deadline Operand) Expression { return Expression{object{"unexpired": deadline.node}} }

func check(kind CheckKind, name string, subjects []SubjectKind) Expression {
	switch len(subjects) {
	case 0:
		return Expression{object{string(kind): name}}
	case 1:
		return Expression{object{string(kind): object{"name": name, "subject": string(subjects[0])}}}
	default:
		return Expression{}
	}
}

func Workspace(name string, subject ...SubjectKind) Expression {
	return check(WorkspaceCheck, name, subject)
}
func Role(name string, subject ...SubjectKind) Expression { return check(RoleCheck, name, subject) }
func Relation(name string, subject ...SubjectKind) Expression {
	return check(RelationCheck, name, subject)
}

func Attribute(path string) Operand { return Operand{object{"attribute": path}} }
func Literal(kind ValueType, value any) Operand {
	return Operand{object{"literal": object{"type": kind.author(), "value": value}}}
}
func Now() Operand { return Operand{object{"now": true}} }
func Deadline(start, duration Operand) Operand {
	return Operand{object{"deadline": []any{start.node, duration.node}}}
}

func compareExpr(operator string, left, right Operand) Expression {
	return Expression{object{operator: []any{left.node, right.node}}}
}

func Equal(left, right Operand) Expression    { return compareExpr("equal", left, right) }
func LessThan(left, right Operand) Expression { return compareExpr("lessThan", left, right) }
func GreaterThan(left, right Operand) Expression {
	return compareExpr("greaterThan", left, right)
}
func LessThanOrEqual(left, right Operand) Expression {
	return compareExpr("lessThanOrEqual", left, right)
}
func GreaterThanOrEqual(left, right Operand) Expression {
	return compareExpr("greaterThanOrEqual", left, right)
}
func InSet(item, set Operand) Expression { return compareExpr("in", item, set) }

type AttributeScope string

const (
	ActorAttributes     AttributeScope = "actor"
	AuthorityAttributes AttributeScope = "authority"
	InitiatorAttributes AttributeScope = "initiator"
	ResourceAttributes  AttributeScope = "resource"
	WorkspaceAttributes AttributeScope = "workspace"
)

func (scope AttributeScope) Typed(name string, kind ValueType) Operand {
	return Operand{object{"attribute": string(scope) + "." + name, "type": kind.author()}}
}
func (scope AttributeScope) Boolean(name string) Operand {
	return scope.Typed(name, ScalarType(Boolean))
}
func (scope AttributeScope) String(name string) Operand { return scope.Typed(name, ScalarType(String)) }
func (scope AttributeScope) Integer(name string) Operand {
	return scope.Typed(name, ScalarType(Integer))
}
func (scope AttributeScope) Duration(name string) Operand {
	return scope.Typed(name, ScalarType(Duration))
}
func (scope AttributeScope) Timestamp(name string) Operand {
	return scope.Typed(name, ScalarType(Timestamp))
}

func getRule(c *Compiled, action string) (*rule, error) {
	if !c.HasAction(action) {
		return nil, contract.ErrInvalidArgument
	}
	return c.rules[action], nil
}
