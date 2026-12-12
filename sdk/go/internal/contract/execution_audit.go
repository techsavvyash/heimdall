package contract

import (
	"regexp"
	"strings"
)

var executionAuditHash = regexp.MustCompile("^[a-f0-9]{64}$")

func executionSubject(v any) bool {
	ref, ok := auditFields(v, []string{"kind", "subject"}, nil)
	return ok && auditEnum(ref["kind"], "human", "agent") && auditText(ref["subject"], 1024, nil)
}
func executionAuditShape(v any) bool {
	e, ok := auditFields(v, []string{"mode", "workspaceId", "clientId", "executionDigest", "workloadDigest", "authority", "lineage"}, []string{"credentialDigest", "instructionDigest", "initiator"})
	if !ok {
		return false
	}
	client, _ := e["clientId"].(string)
	if !auditEnum(e["mode"], "independent", "delegated", "instructed") || !auditText(e["workspaceId"], 128, auditToken) ||
		!ValidClientID(client) || !executionSubject(e["authority"]) || !auditText(e["executionDigest"], 64, executionAuditHash) || !auditText(e["workloadDigest"], 64, executionAuditHash) {
		return false
	}
	for _, key := range []string{"credentialDigest", "instructionDigest"} {
		if v, ok := e[key]; ok && !auditText(v, 64, executionAuditHash) {
			return false
		}
	}
	if v, ok := e["initiator"]; ok && !executionSubject(v) {
		return false
	}
	lineage, ok := e["lineage"].([]any)
	if !ok || len(lineage) > 32 {
		return false
	}
	seen := map[string]bool{}
	for _, v := range lineage {
		s, ok := v.(string)
		if !ok || !executionAuditHash.MatchString(s) || seen[s] {
			return false
		}
		seen[s] = true
	}
	return true
}

func validExecutionActor(e AuditEvent, origin string) bool {
	x := e.Actor.Execution
	if e.Actor.ClientID != "" && (origin != "sdk" || e.Source != "sdk" || e.Actor.Kind != "user" || x != nil || !ValidClientID(e.Actor.ClientID)) {
		return false
	}
	if x == nil {
		return e.Actor.Kind != "agent"
	}
	if origin != "sdk" || e.Source != "sdk" || !executionAuditShape(x) || !auditEnum(e.Actor.Kind, "user", "agent") || e.Actor.Subject == "" ||
		!auditEnum(e.EventType, "heimdall.authorization.requested", "heimdall.authorization.completed", "heimdall.authentication.completed", "heimdall.policy.completed") ||
		e.TenantID == nil || *e.TenantID == "" || (auditEnum(e.Outcome, "allow", "succeeded") && *e.TenantID != x["workspaceId"]) {
		return false
	}
	kind := "human"
	if e.Actor.Kind == "agent" {
		kind = "agent"
	}
	if (kind == "agent") != strings.HasPrefix(e.Actor.Subject, "heimdall_agent_") || (kind == "agent") != (x["credentialDigest"] != nil) {
		return false
	}
	for _, key := range []string{"authority", "initiator"} {
		if ref, ok := x[key].(map[string]any); ok && (ref["kind"] == "agent") != strings.HasPrefix(ref["subject"].(string), "heimdall_agent_") {
			return false
		}
	}
	authority := x["authority"].(map[string]any)
	own := authority["kind"] == kind && authority["subject"] == e.Actor.Subject
	count := len(x["lineage"].([]any))
	initiator, _ := x["initiator"].(map[string]any)
	if x["mode"] == "delegated" {
		return !own && count > 0 && initiator == nil && x["instructionDigest"] == nil
	}
	if !own || count != 0 {
		return false
	}
	if x["mode"] == "instructed" {
		return initiator != nil && initiator["subject"] != e.Actor.Subject && x["instructionDigest"] != nil
	}
	return initiator == nil && x["instructionDigest"] == nil
}
