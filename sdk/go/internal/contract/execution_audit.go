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

func assignmentAuditShape(v, kind any) bool {
	a, ok := auditFields(v, []string{"mode", "workspaceId", "clientId", "executionDigest", "workloadDigest"},
		[]string{"credentialDigest", "authorityReferenceDigest"})
	if !ok || !auditEnum(kind, "user", "agent") || !auditEnum(a["mode"], "independent", "delegated", "instructed") {
		return false
	}
	client, _ := a["clientId"].(string)
	credential, hasCredential := a["credentialDigest"]
	authority, hasAuthority := a["authorityReferenceDigest"]
	return auditText(a["workspaceId"], 128, auditToken) && ValidClientID(client) &&
		auditText(a["executionDigest"], 64, executionAuditHash) && auditText(a["workloadDigest"], 64, executionAuditHash) &&
		hasCredential == (kind == "agent") && (!hasCredential || auditText(credential, 64, executionAuditHash)) &&
		hasAuthority == (a["mode"] != "independent") && (!hasAuthority || auditText(authority, 64, executionAuditHash))
}

// Assignment metadata is admissible only at initial binding. The task's
// resolved authority stays in the execution form on subsequent events.
func validAssignmentActor(e AuditEvent, origin string) bool {
	a := e.Actor.Assignment
	return origin == "sdk" && e.Source == "sdk" &&
		auditEnum(e.EventType, "heimdall.authorization.requested", "heimdall.authorization.completed") &&
		e.Action == "executions.bind" && e.Permission == e.Action && auditText(e.OperationID, 128, auditToken) &&
		e.Actor.Execution == nil && e.Actor.ClientID == "" && auditText(e.Actor.Issuer, 2048, nil) &&
		auditText(e.Actor.Subject, 1024, nil) &&
		strings.HasPrefix(e.Actor.Subject, "heimdall_agent_") == (e.Actor.Kind == "agent") &&
		assignmentAuditShape(a, e.Actor.Kind) && e.TenantID != nil && *e.TenantID == a["workspaceId"] &&
		e.Target.Type == "execution" && e.Target.ID == a["executionDigest"]
}

func validExecutionActor(e AuditEvent, origin string) bool {
	if e.Actor.Assignment != nil {
		return validAssignmentActor(e, origin)
	}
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
