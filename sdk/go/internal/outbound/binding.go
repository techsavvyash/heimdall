package outbound

import (
	"encoding/json"
	"maps"
	"regexp"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

var (
	tokenPattern      = regexp.MustCompile(`^[A-Za-z0-9_-]{1,128}$`)
	permissionPattern = regexp.MustCompile(`^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$`)
	digestPattern     = regexp.MustCompile(`^[0-9a-f]{64}$`)
)

const maxSafeInteger = 9007199254740991

func validPermission(value string) bool {
	return len(value) <= 128 && permissionPattern.MatchString(value)
}

func validText(value string) bool { return value != "" && utf8.ValidString(value) }

func validScope(scope Scope) bool {
	return tokenPattern.MatchString(scope.ProductID) &&
		tokenPattern.MatchString(scope.Environment) && tokenPattern.MatchString(scope.WorkspaceID)
}

func resourceOf(value Resource) (map[string]any, error) {
	if !validPermission(value.Type) || strings.Contains(value.Type, ".") ||
		!tokenPattern.MatchString(value.ID) || !tokenPattern.MatchString(value.Incarnation) {
		return nil, contract.ErrInvalidArgument
	}
	return map[string]any{"type": value.Type, "id": value.ID, "incarnation": value.Incarnation}, nil
}

func effectOf(effect Effect) (map[string]any, error) {
	if !tokenPattern.MatchString(effect.ConnectionID) ||
		effect.ConnectionGeneration < 1 || effect.ConnectionGeneration > maxSafeInteger ||
		!tokenPattern.MatchString(effect.AccountID) || !tokenPattern.MatchString(effect.DestinationID) ||
		!digestPattern.MatchString(effect.ContentDigest) ||
		(effect.FactsDigest != "" && !digestPattern.MatchString(effect.FactsDigest)) {
		return nil, contract.ErrInvalidArgument
	}
	resource, err := resourceOf(effect.Resource)
	if err != nil {
		return nil, err
	}
	value := map[string]any{
		"connectionId": effect.ConnectionID, "connectionGeneration": float64(effect.ConnectionGeneration),
		"accountId": effect.AccountID, "destinationId": effect.DestinationID, "contentDigest": effect.ContentDigest,
		"resource": resource,
	}
	if effect.FactsDigest != "" {
		value["factsDigest"] = effect.FactsDigest
	}
	return value, nil
}

func validActor(actor Actor) bool {
	return (actor.Kind == "human" || actor.Kind == "agent") &&
		validText(actor.Issuer) && validText(actor.Subject)
}

func identityOf(raw Identity) (Identity, error) {
	if !validActor(raw.Actor) || !validActor(raw.Authority) ||
		(raw.Mode != "independent" && raw.Mode != "delegated" && raw.Mode != "instructed") ||
		(raw.Mode == "instructed") != (raw.Initiator != nil) ||
		(raw.Mode == "delegated") == (raw.Actor == raw.Authority) ||
		(raw.Mode != "independent" && raw.ExecutionID == "") ||
		(raw.ExecutionID != "" && !tokenPattern.MatchString(raw.ExecutionID)) {
		return Identity{}, contract.ErrUnauthenticated
	}
	if raw.Initiator != nil && !validActor(*raw.Initiator) {
		return Identity{}, contract.ErrUnauthenticated
	}
	return cloneIdentity(raw), nil
}

func cloneIdentity(identity Identity) Identity {
	if identity.Initiator != nil {
		initiator := *identity.Initiator
		identity.Initiator = &initiator
	}
	return identity
}

func scopeObject(scope Scope) map[string]any {
	return map[string]any{
		"productId": scope.ProductID, "environment": scope.Environment, "workspaceId": scope.WorkspaceID,
	}
}

func tagged(value any) any {
	switch value := value.(type) {
	case []any:
		result := make([]any, 1, len(value)+1)
		result[0] = "array"
		for _, item := range value {
			result = append(result, tagged(item))
		}
		return result
	case map[string]any:
		result := make([]any, 1, len(value)+1)
		result[0] = "object"
		for _, key := range slices.Sorted(maps.Keys(value)) {
			result = append(result, []any{key, tagged(value[key])})
		}
		return result
	default:
		return value
	}
}

func snapshot(value any) ([]byte, string, error) {
	body, err := json.Marshal(value)
	if err != nil || len(body) > 1048576 {
		return nil, "", contract.ErrInvalidArgument
	}
	var copy any
	if err = json.Unmarshal(body, &copy); err != nil {
		return nil, "", contract.ErrInvalidArgument
	}
	digest, err := contract.AuditDigest(map[string]any{"value": tagged(copy)})
	return body, digest, err
}

type boundCheck struct {
	check   Check
	binding string
}

func checkOf(check Check) (boundCheck, error) {
	if !validPermission(check.Permission) {
		return boundCheck{}, contract.ErrInvalidArgument
	}
	var resource, attributes any
	if check.Resource != nil {
		body, err := resourceOf(*check.Resource)
		if err != nil {
			return boundCheck{}, err
		}
		copy := *check.Resource
		check.Resource, resource = &copy, body
	}
	if check.Attributes != nil {
		body, digest, err := snapshot(check.Attributes)
		if err != nil {
			return boundCheck{}, err
		}
		var clone map[string]any
		if err := json.Unmarshal(body, &clone); err != nil {
			return boundCheck{}, contract.ErrInvalidArgument
		}
		check.Attributes, attributes = clone, digest
	}
	binding, err := contract.AuditDigest(map[string]any{
		"permission": check.Permission, "resource": resource, "attributes": attributes,
	})
	return boundCheck{check: check, binding: binding}, err
}

func checksOf(checks []Check) ([]boundCheck, error) {
	if len(checks) == 0 {
		return nil, contract.ErrInvalidArgument
	}
	bound := make([]boundCheck, len(checks))
	seen := make(map[string]bool, len(checks))
	for i, check := range checks {
		item, err := checkOf(check)
		if err != nil {
			return nil, err
		}
		if seen[item.binding] {
			return nil, contract.ErrInvalidArgument
		}
		seen[item.binding] = true
		bound[i] = item
	}
	slices.SortFunc(bound, func(left, right boundCheck) int { return strings.Compare(left.binding, right.binding) })
	return bound, nil
}
