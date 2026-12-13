package policy

import (
	"maps"
	"regexp"
	"slices"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

type attribute struct {
	kind   ValueType
	source AttributeSource
	maxAge *int64
}

type operand struct {
	kind  string
	value any
	path  string
	typ   ValueType
	left  *operand
	right *operand
}

type predicate struct {
	kind       CheckKind
	name       string
	subject    SubjectKind
	historical bool
}

type rule struct {
	kind     string
	children []*rule
	check    predicate
	left     *operand
	right    *operand
}

var (
	namePattern = regexp.MustCompile(`^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$`)
	pathPattern = regexp.MustCompile(`^(actor|authority|initiator|resource|workspace)\.[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)*$`)
)

func declaredNames(list []string) (map[string]bool, error) {
	names := make(map[string]bool, len(list))
	for _, name := range list {
		if !namePattern.MatchString(name) || names[name] {
			return nil, contract.ErrInvalidArgument
		}
		names[name] = true
	}
	return names, nil
}

func validSubject(subject SubjectKind) bool {
	return subject == Actor || subject == Authority || subject == Initiator
}

func single(input any) (string, any, bool) {
	obj, ok := input.(object)
	if !ok || len(obj) != 1 {
		return "", nil, false
	}
	for operator, value := range obj {
		return operator, value, true
	}
	return "", nil, false
}

func addDeadline(start, duration int64) (int64, error) {
	if start > safeMax-duration {
		return 0, contract.ErrInvalidArgument
	}
	return start + duration, nil
}

func compileOperand(input any, attributes map[string]attribute, depth int) (*operand, error) {
	obj, ok := input.(object)
	if !ok || depth >= 32 {
		return nil, contract.ErrInvalidArgument
	}
	if name, exists := obj["attribute"]; exists {
		fields, valid := fields(obj, []string{"attribute"}, "type")
		path, pathOK := name.(string)
		declared, declaredOK := attributes[path]
		if !valid || !pathOK || !declaredOK {
			return nil, contract.ErrInvalidArgument
		}
		if explicit, present := fields["type"]; present {
			kind, ok := readType(explicit)
			if !ok || kind != declared.kind {
				return nil, contract.ErrInvalidArgument
			}
		}
		return &operand{kind: "attribute", path: path, typ: declared.kind}, nil
	}
	operator, value, ok := single(obj)
	if !ok {
		return nil, contract.ErrInvalidArgument
	}
	switch operator {
	case "literal":
		obj, ok := fields(value, []string{"type", "value"})
		kind, kindOK := readType(obj["type"])
		if !ok || !kindOK {
			return nil, contract.ErrInvalidArgument
		}
		normalized, ok := normalize(kind, obj["value"], true)
		if !ok {
			return nil, contract.ErrInvalidArgument
		}
		return &operand{kind: operator, value: normalized, typ: kind}, nil
	case "now":
		if flag, ok := value.(bool); ok && flag {
			return &operand{kind: operator, typ: ScalarType(Timestamp)}, nil
		}
	case "deadline":
		left, right, err := compilePair(value, attributes, depth)
		if err != nil || left.typ != ScalarType(Timestamp) || right.typ != ScalarType(Duration) {
			return nil, contract.ErrInvalidArgument
		}
		if left.kind == "literal" && right.kind == "literal" {
			if _, err := addDeadline(left.value.(int64), right.value.(int64)); err != nil {
				return nil, err
			}
		}
		return &operand{kind: operator, typ: ScalarType(Timestamp), left: left, right: right}, nil
	}
	return nil, contract.ErrInvalidArgument
}

func compilePair(input any, attributes map[string]attribute, depth int) (*operand, *operand, error) {
	items, ok := input.([]any)
	if !ok || len(items) != 2 {
		return nil, nil, contract.ErrInvalidArgument
	}
	left, err := compileOperand(items[0], attributes, depth+1)
	if err != nil {
		return nil, nil, err
	}
	right, err := compileOperand(items[1], attributes, depth+1)
	return left, right, err
}

func compileCheck(kind CheckKind, input any, names map[string]bool, negative bool) (*rule, error) {
	historical := kind == RelationCheck && negative
	subject := Authority
	if historical {
		subject = Actor
	}
	name, shorthand := input.(string)
	if !shorthand {
		ref, ok := fields(input, []string{"name", "subject"})
		selected, subjectOK := ref["subject"].(string)
		name, shorthand = ref["name"].(string)
		subject = SubjectKind(selected)
		if !ok || !subjectOK || !shorthand || !validSubject(subject) {
			return nil, contract.ErrInvalidArgument
		}
	}
	if !names[name] || (historical && subject != Actor) {
		return nil, contract.ErrInvalidArgument
	}
	return &rule{kind: "check", check: predicate{kind, name, subject, historical}}, nil
}

func compileRule(input any, attributes map[string]attribute, names map[CheckKind]map[string]bool, depth int, negative bool) (*rule, error) {
	operator, value, ok := single(input)
	if !ok || depth >= 32 {
		return nil, contract.ErrInvalidArgument
	}
	switch operator {
	case "allOf", "anyOf":
		items, ok := value.([]any)
		if !ok || len(items) == 0 {
			return nil, contract.ErrInvalidArgument
		}
		children := make([]*rule, len(items))
		for i, item := range items {
			child, err := compileRule(item, attributes, names, depth+1, negative)
			if err != nil {
				return nil, err
			}
			children[i] = child
		}
		return &rule{kind: operator, children: children}, nil
	case "not":
		child, err := compileRule(value, attributes, names, depth+1, !negative)
		if err != nil {
			return nil, err
		}
		return &rule{kind: operator, children: []*rule{child}}, nil
	case "unexpired":
		deadline, err := compileOperand(value, attributes, depth+1)
		if err != nil || deadline.typ != ScalarType(Timestamp) {
			return nil, contract.ErrInvalidArgument
		}
		return &rule{kind: operator, left: deadline}, nil
	case "workspace", "role", "relation":
		kind := CheckKind(operator)
		return compileCheck(kind, value, names[kind], negative)
	case "equal", "in", "lessThan", "lessThanOrEqual", "greaterThan", "greaterThanOrEqual":
		left, right, err := compilePair(value, attributes, depth)
		if err != nil {
			return nil, err
		}
		if !validComparison(operator, left.typ, right.typ) {
			return nil, contract.ErrInvalidArgument
		}
		return &rule{kind: operator, left: left, right: right}, nil
	default:
		return nil, contract.ErrInvalidArgument
	}
}

func validComparison(operator string, left, right ValueType) bool {
	if operator == "in" {
		return left.Scalar != "" && right.SetOf == left.Scalar
	}
	if left != right {
		return false
	}
	return operator == "equal" || left.Scalar == Integer || left.Scalar == Duration || left.Scalar == Timestamp
}

func (node *operand) author() object {
	switch node.kind {
	case "attribute":
		return object{"attribute": node.path}
	case "literal":
		return object{"literal": object{"type": node.typ.author(), "value": authorValue(node.typ, node.value)}}
	case "now":
		return object{"now": true}
	default:
		return object{"deadline": []any{node.left.author(), node.right.author()}}
	}
}

func (node *rule) author() object {
	switch node.kind {
	case "allOf", "anyOf":
		items := make([]any, len(node.children))
		for i, child := range node.children {
			items[i] = child.author()
		}
		return object{node.kind: items}
	case "not":
		return object{"not": node.children[0].author()}
	case "unexpired":
		return object{"unexpired": node.left.author()}
	case "check":
		return object{string(node.check.kind): object{"name": node.check.name, "subject": string(node.check.subject)}}
	default:
		return object{node.kind: []any{node.left.author(), node.right.author()}}
	}
}

func compileAttributes(input any) (map[string]attribute, object, error) {
	attributes := make(map[string]attribute)
	authored := make(object)
	obj, ok := input.(object)
	if !ok || obj == nil {
		return nil, nil, contract.ErrInvalidArgument
	}
	for path, value := range obj {
		data, ok := fields(value, []string{"type", "source"}, "maxAge")
		kind, kindOK := readType(data["type"])
		source, sourceOK := data["source"].(string)
		if !ok || !kindOK || !sourceOK || !pathPattern.MatchString(path) ||
			(AttributeSource(source) != PerCall && AttributeSource(source) != Resolver) {
			return nil, nil, contract.ErrInvalidArgument
		}
		attr := attribute{kind: kind, source: AttributeSource(source)}
		out := object{"type": kind.author(), "source": source}
		if input, exists := data["maxAge"]; exists {
			value, ok := readDuration(input, true)
			if !ok || attr.source != Resolver {
				return nil, nil, contract.ErrInvalidArgument
			}
			attr.maxAge = &value
			out["maxAge"] = value
		}
		attributes[path] = attr
		authored[path] = out
	}
	return attributes, authored, nil
}

func compile(input any, declarations Declarations) (*Compiled, error) {
	actions, err := declaredNames(declarations.Actions)
	if err != nil {
		return nil, err
	}
	names := make(map[CheckKind]map[string]bool)
	for kind, list := range map[CheckKind][]string{
		WorkspaceCheck: declarations.WorkspacePermissions,
		RoleCheck:      declarations.Roles,
		RelationCheck:  declarations.Relations,
	} {
		names[kind], err = declaredNames(list)
		if err != nil {
			return nil, err
		}
	}
	doc, ok := fields(input, []string{"schemaVersion", "permissions"}, "attributes")
	version, versionOK := safeInteger(doc["schemaVersion"])
	if !ok || !versionOK || version != 1 {
		return nil, contract.ErrInvalidArgument
	}
	rawAttributes, exists := doc["attributes"]
	if !exists {
		rawAttributes = object{}
	}
	attributes, authoredAttributes, err := compileAttributes(rawAttributes)
	if err != nil {
		return nil, err
	}
	permissions, ok := doc["permissions"].(object)
	if !ok || len(permissions) == 0 {
		return nil, contract.ErrInvalidArgument
	}
	rules := make(map[string]*rule, len(permissions))
	authoredRules := make(object, len(permissions))
	for _, action := range slices.Sorted(maps.Keys(permissions)) {
		if !actions[action] {
			return nil, contract.ErrInvalidArgument
		}
		rule, err := compileRule(permissions[action], attributes, names, 0, false)
		if err != nil {
			return nil, err
		}
		rules[action] = rule
		authoredRules[action] = rule.author()
	}
	body := canonical(object{"schemaVersion": 1, "attributes": authoredAttributes, "permissions": authoredRules})
	return &Compiled{canonical: body, digest: digest(body), attributes: attributes, rules: rules}, nil
}
