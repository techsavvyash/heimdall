package rolepolicy

import (
	"crypto/sha256"
	"encoding/hex"
	"regexp"
	"strconv"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

const maxRevision int64 = 9007199254740991

var tokenPattern = regexp.MustCompile(`^[A-Za-z0-9_-]+$`)
var digestPattern = regexp.MustCompile(`^[a-f0-9]{64}$`)

func token(value string, max int) bool {
	return len(value) <= max && tokenPattern.MatchString(value)
}
func validScope(scope Scope) bool {
	return token(scope.ProductID, 64) && token(scope.Environment, 64) && token(scope.WorkspaceID, 128)
}
func validBinding(binding Binding) bool {
	return token(binding.StoreID, 128) && token(binding.ModelID, 128) && digestPattern.MatchString(binding.ModelHash) &&
		binding.ManifestVersion > 0 && binding.ManifestVersion <= 2147483647
}
func digest(value string) string {
	h := sha256.Sum256([]byte(value))
	return hex.EncodeToString(h[:])
}
func scopeKey(scope Scope) string {
	return scope.ProductID + "|" + scope.Environment + "|" + scope.WorkspaceID
}
func workspace(scope Scope) string { return "workspace:" + scope.WorkspaceID }
func customRole(scope Scope, roleID string) string {
	return "workspace_role:v1." + digest("heimdall.role.scope.v1|"+scopeKey(scope)) + "." + roleID
}
func membership(scope Scope, identityHash string, generation int64) string {
	return "role_membership:v1." + digest("heimdall.role.membership.v1|"+scopeKey(scope)+"|"+identityHash+"|"+strconv.FormatInt(generation, 10))
}
func MembershipTuple(scope Scope, user string, generation int64) (Tuple, error) {
	if !validScope(scope) || generation < 1 || generation > maxRevision {
		return Tuple{}, contract.ErrInvalidArgument
	}
	if _, err := contract.DecodeIdentity(user); err != nil {
		return Tuple{}, err
	}
	return Tuple{User: user, Relation: "identity", Object: membership(scope, digest(user), generation)}, nil
}
func assignmentTuple(scope Scope, roleID, identityHash string, generation int64) Tuple {
	return Tuple{User: membership(scope, identityHash, generation) + "#identity", Relation: "member", Object: customRole(scope, roleID)}
}
