package resources

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"maps"
	"regexp"
	"slices"
	"strconv"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

const maxSafe = 9_007_199_254_740_991

var (
	tokenPattern      = regexp.MustCompile(`^[A-Za-z0-9_-]+$`)
	namePattern       = regexp.MustCompile(`^[a-z][a-z0-9_]*$`)
	digestPattern     = regexp.MustCompile(`^[a-f0-9]{64}$`)
	assignmentPattern = regexp.MustCompile(`^r_(0|[1-9][0-9]?)$`)
)

func token(value string, max int) bool {
	return len(value) > 0 && len(value) <= max && tokenPattern.MatchString(value)
}

func name(value string, max int) bool {
	return len(value) <= max && namePattern.MatchString(value)
}

func revision(value string) bool {
	n, err := strconv.ParseInt(value, 10, 64)
	return err == nil && n > 0 && strconv.FormatInt(n, 10) == value
}

func timestamp(value int64) bool  { return value >= 0 && value <= maxSafe }
func generation(value int64) bool { return value > 0 && timestamp(value) }

func canonicalUser(value string) bool {
	_, err := contract.DecodeIdentity(value)
	return err == nil
}

func validKind(value Kind) bool {
	return value == Initialize || value == Grant || value == Revoke || value == Retire
}

func validRef(ref ResourceRef) bool {
	return token(ref.WorkspaceID, 128) && name(ref.Type, 48) && token(ref.ID, 128)
}

func validScope(scope Scope) bool {
	return token(scope.ProductID, 64) && token(scope.Environment, 64) && token(scope.StoreID, 128) &&
		token(scope.ModelID, 128) && digestPattern.MatchString(scope.ModelHash) && generation(int64(scope.ManifestVersion)) &&
		(scope.PolicyRevision == "" || token(scope.PolicyRevision, 128))
}

func stringPointer(value string) *string {
	if value == "" {
		return nil
	}
	return &value
}

func stringValue(value *string) string {
	if value == nil {
		return ""
	}
	return *value
}

func hashText(value string) string {
	raw := sha256.Sum256([]byte(value))
	return hex.EncodeToString(raw[:])
}

func hash(values ...any) string {
	// The shared graph encodings contain only validated ASCII values and
	// integers. Arbitrary strings such as the operation key are hashed first.
	payload, err := json.Marshal(values)
	if err != nil {
		panic("incompatible resource encoding")
	}
	return hashText(string(payload))
}

func layoutPin(scope Scope, workspace string, def Definition) string {
	relations := make([][3]string, 0, len(def.Relations))
	for _, name := range slices.Sorted(maps.Keys(def.Relations)) {
		mapping := def.Relations[name]
		relations = append(relations, [3]string{name, mapping.Assignment, mapping.Kind})
	}
	return hash("heimdall.resource-layout.v1", scope.ProductID, scope.Environment, workspace,
		scope.StoreID, def.GraphType, stringPointer(def.CreatorRelation), relations)
}

func operationPin(scope Scope, layout string) string {
	return hash("heimdall.resource-operation-pin.v1", layout, scope.ModelID, scope.ModelHash,
		scope.ManifestVersion, stringPointer(scope.PolicyRevision))
}

func operationKey(scope Scope, request Mutation) string {
	return hash("heimdall.resource-operation.v1", scope.ProductID, scope.Environment,
		request.Kind, request.Actor, hashText(request.IdempotencyKey))
}

func requestDigest(id string, ref ResourceRef, request Mutation, bound string) string {
	return hash("heimdall.resource-request.v1", id, ref.WorkspaceID, ref.Type, ref.ID, request.Incarnation,
		stringPointer(request.Relation), stringPointer(request.Target), request.ExpiresAt, bound)
}

func object(scope Scope, ref Incarnation, graphType string, history bool) string {
	domain := "heimdall.resource-incarnation.v1"
	if history {
		domain = "heimdall.resource-authorship.v1"
	}
	return graphType + ":" + hash(domain, scope.ProductID, scope.Environment, ref.WorkspaceID, ref.Type, ref.ID, ref.Incarnation)
}

func generationSubject(scope Scope, workspace, user string, lifetime int64) string {
	return "user:heimdall_generation_v1_" + hash(
		"heimdall.resource-assignee.v1", scope.ProductID, scope.Environment, workspace, user, lifetime,
	)
}

func workspaceMembers(workspace string) string {
	return "workspace:" + workspace + "#member"
}

func parent(scope Scope, ref Incarnation, def Definition) Tuple {
	return Tuple{User: "workspace:" + ref.WorkspaceID, Relation: "parent", Object: object(scope, ref, def.GraphType, false)}
}

func author(scope Scope, ref Incarnation, def Definition, user string) Tuple {
	return Tuple{User: user, Relation: def.Relations[def.CreatorRelation].Assignment, Object: object(scope, ref, def.GraphType, true)}
}

func edge(scope Scope, ref Incarnation, def Definition, relation, user string) Tuple {
	return Tuple{User: user, Relation: def.Relations[relation].Assignment, Object: object(scope, ref, def.GraphType, false)}
}

func ValidDefinition(def Definition, kind string) bool {
	if def.GraphType != "resource_"+kind {
		return false
	}
	assignments := make(map[string]struct{}, len(def.Relations))
	for relation, mapping := range def.Relations {
		_, duplicate := assignments[mapping.Assignment]
		if duplicate || !name(relation, 64) || !assignmentPattern.MatchString(mapping.Assignment) ||
			!name(mapping.Manage, 64) || (mapping.Kind != "user" && mapping.Kind != "workspace_members") {
			return false
		}
		assignments[mapping.Assignment] = struct{}{}
	}
	return def.CreatorRelation == "" || def.Relations[def.CreatorRelation].Kind == "user"
}

func validateCommand(command Command, scope Scope, def Definition) error {
	layout := layoutPin(scope, command.Resource.WorkspaceID, def)
	if !validRef(command.Resource.ResourceRef) || !token(command.Resource.Incarnation, 128) ||
		!validKind(command.Kind) || !canonicalUser(command.Actor) || !generation(command.ActorGeneration) ||
		command.Pin != layout || command.OperationPin != operationPin(scope, layout) ||
		stringValue(command.CreatorRelation) != def.CreatorRelation ||
		(command.ExpiresAt != nil && !timestamp(*command.ExpiresAt)) {
		return contract.ErrUnavailable
	}
	blankTarget := command.Target == nil && command.TargetGeneration == nil
	relation := stringValue(command.Relation)
	subject := stringValue(command.EdgeSubject)
	workspace := command.Resource.WorkspaceID
	if command.Kind == Initialize || command.Kind == Retire {
		if blankTarget && command.Manage == nil {
			createsAuthor := command.Kind == Initialize && def.CreatorRelation != ""
			if createsAuthor {
				if relation == def.CreatorRelation && subject == generationSubject(scope, workspace, command.Actor, command.ActorGeneration) {
					return nil
				}
			} else if command.Relation == nil && command.EdgeSubject == nil && command.ExpiresAt == nil {
				return nil
			}
		}
		return contract.ErrUnavailable
	}
	mapping, defined := def.Relations[relation]
	if !defined || relation == def.CreatorRelation || mapping.Manage != stringValue(command.Manage) ||
		(command.Kind == Revoke && command.ExpiresAt != nil) {
		return contract.ErrUnavailable
	}
	if mapping.Kind == "workspace_members" {
		if blankTarget && subject == workspaceMembers(workspace) {
			return nil
		}
	} else if target := stringValue(command.Target); canonicalUser(target) && command.TargetGeneration != nil {
		lifetime := *command.TargetGeneration
		if generation(lifetime) && subject == generationSubject(scope, workspace, target, lifetime) {
			return nil
		}
	}
	return contract.ErrUnavailable
}
