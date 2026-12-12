package delegation

import (
	"crypto/sha256"
	"encoding/hex"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

const maxSafeInteger int64 = 9007199254740991

var (
	identifierPattern   = regexp.MustCompile(`^[A-Za-z0-9_-]+$`)
	clientPattern       = regexp.MustCompile(`^[A-Za-z0-9_-]+(@[A-Za-z0-9_-]+)?$`)
	permissionPattern   = regexp.MustCompile(`^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$`)
	resourceTypePattern = regexp.MustCompile(`^[a-z][a-z0-9_]{0,63}$`)
	digestPattern       = regexp.MustCompile(`^[a-f0-9]{64}$`)
)

func text(value string, max int) bool {
	return value != "" && len(value) <= max && utf8.ValidString(value) && !strings.ContainsRune(value, 0)
}

func identifier(value string, max int) bool {
	return len(value) <= max && identifierPattern.MatchString(value)
}

func positive(value int64) bool { return value > 0 && value <= maxSafeInteger }

func validScope(scope Scope) bool {
	return identifier(scope.ProductID, 64) && identifier(scope.Environment, 64) && identifier(scope.WorkspaceID, 128)
}

func validLimits(limits Limits) bool {
	return limits.MaxDepth > 0 && limits.MaxDepth <= 32 && positive(limits.MaxLifetimeMS)
}

func validClient(clientID string, audience string) bool {
	return len(clientID) <= 128 && clientPattern.MatchString(clientID) && text(audience, 2048)
}

func validActor(actor ActorRef) bool {
	return (actor.Kind == "human" || actor.Kind == "agent") && text(actor.Issuer, 2048) && text(actor.Subject, 1024)
}

func actorFields(actor ActorRef) []string { return []string{actor.Kind, actor.Issuer, actor.Subject} }

func validTarget(target Target) bool {
	if len(target.Permission) > 128 || !permissionPattern.MatchString(target.Permission) {
		return false
	}
	return (target.ResourceType == "" && target.ResourceID == "") ||
		(resourceTypePattern.MatchString(target.ResourceType) && identifier(target.ResourceID, 128))
}

func targetKey(target Target) string {
	return target.Permission + ":" + target.ResourceType + ":" + target.ResourceID
}

func targetRefs(targets []Target) ([]Target, error) {
	if len(targets) == 0 || len(targets) > 64 {
		return nil, contract.ErrInvalidArgument
	}
	for _, target := range targets {
		if !validTarget(target) {
			return nil, contract.ErrInvalidArgument
		}
	}
	refs := slices.Clone(targets)
	slices.SortFunc(refs, func(a, b Target) int { return strings.Compare(targetKey(a), targetKey(b)) })
	for i := 1; i < len(refs); i++ {
		if refs[i] == refs[i-1] {
			return nil, contract.ErrInvalidArgument
		}
	}
	return refs, nil
}

func validEvidence(evidence ExecutionEvidence) bool {
	if !identifier(evidence.ExecutionID, 128) || !validActor(evidence.Executor) ||
		!validClient(evidence.ClientID, evidence.Audience) || !digestPattern.MatchString(evidence.ProofDigest) {
		return false
	}
	return (evidence.Mode == Independent && evidence.AuthorityID == "") ||
		((evidence.Mode == Delegated || evidence.Mode == Instructed) && identifier(evidence.AuthorityID, 128))
}

func evidenceFields(evidence ExecutionEvidence) []string {
	return append(actorFields(evidence.Executor), evidence.ClientID, evidence.Audience,
		evidence.ExecutionID, string(evidence.Mode), evidence.AuthorityID, evidence.ProofDigest)
}

func validateCaller(caller Caller) error {
	if !validActor(caller.Actor) || !validClient(caller.ClientID, caller.Audience) {
		return contract.ErrInvalidArgument
	}
	if caller.Execution == nil && caller.Actor.Kind == "agent" {
		return contract.ErrForbidden
	}
	if execution := caller.Execution; execution != nil {
		if !validEvidence(*execution) {
			return contract.ErrInvalidArgument
		}
		if caller.Actor != execution.Executor || caller.ClientID != execution.ClientID || caller.Audience != execution.Audience {
			return contract.ErrForbidden
		}
	}
	return nil
}

func callerFields(caller Caller) []string {
	fields := append(actorFields(caller.Actor), caller.ClientID, caller.Audience)
	if caller.Execution == nil {
		return append(fields, "unbound")
	}
	return append(append(fields, "bound"), evidenceFields(*caller.Execution)...)
}

func operationDigest(command string, fields []string) string {
	hash := sha256.New()
	for _, field := range append([]string{"heimdall/delegation/v1", command}, fields...) {
		_, _ = hash.Write([]byte(strconv.Itoa(len(field))))
		_, _ = hash.Write([]byte(":"))
		_, _ = hash.Write([]byte(field))
	}
	return hex.EncodeToString(hash.Sum(nil))
}

func targetFields(fields []string, targets []Target) []string {
	for _, target := range targets {
		fields = append(fields, targetKey(target))
	}
	return fields
}
