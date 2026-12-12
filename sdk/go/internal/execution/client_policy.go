// Package execution enforces the verified client boundary before any business grant.
package execution

import (
	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
	"slices"
	"strings"
)

var controls = []string{
	"roles.list",
	"role_policy.read",
	"role_policy.set",
	"role_policy.create",
	"role_policy.update",
	"role_policy.retire",
	"role_policy.assign",
	"role_policy.unassign",
	"role_policy.initialize",
	"role_policy.preview",
	"role_policy.recover",
	"role_policy.migrate",
	"resource.initialize",
	"resource.retire",
	"resource.grant",
	"resource.revoke",
	"resource.recover",
	"resources.list",
	"workspaces.list",
	"workspace.member",
	"membership.list",
	"membership.import",
	"membership.add_member",
	"membership.assign_roles",
	"membership.remove_member",
	"ownership.transfer",
	"ownership.grant_owner",
	"ownership.revoke_owner",
	"ownership.remove_owner",
	"ownership.import_owner",
	"invitation.issue",
	"invitation.accept",
	"workspace.create",
	"workspace.operation.read",
	"workspace.operation.resume",
	"workspace.suspend",
	"workspace.resume",
	"workspace.retire",
	"sessions.list",
	"sessions.revoke",
	"sessions.revoke_all",
	"sessions.revoke_by_client",
	"sessions.retry_provider_cleanup",
	"agents.register",
	"agents.add_credential",
	"agents.rotate_credential",
	"agents.revoke_credential",
	"agents.disable",
	"agents.status",
	"agents.retry_cleanup",
	"managed.export.workspaces",
	"managed.export.operations",
	"audit.retention.retire",
	"audit.hold.administrative.acquire",
	"audit.hold.administrative.release",
	"audit.hold.retry.acquire",
	"audit.hold.retry.release",
}

type ClientRule struct {
	RequiredScope string `json:"requiredScope,omitempty"`
	Permission    string `json:"permission"`
	ResourceType  string `json:"resourceType,omitempty"`
	DelegateWith  string `json:"delegateWith,omitempty"`
	RequestWith   string `json:"requestWith,omitempty"`
	RecipientWith string `json:"recipientWith,omitempty"`
}
type ClientPolicy struct {
	ClientID       string       `json:"clientId"`
	Principals     []string     `json:"principals"`
	Modes          []string     `json:"modes"`
	AllGranted     bool         `json:"allGranted,omitempty"`
	Permissions    []ClientRule `json:"permissions,omitempty"`
	Administration []string     `json:"administration,omitempty"`
}
type Catalog func(permission, resourceType string) bool
type Registry struct {
	clients map[string]*compiled
	known   Catalog
}
type key struct{ permission, resourceType string }
type compiled struct {
	all                               bool
	principals, modes, administration map[string]bool
	rules                             map[key]ClientRule
}

func entries(values, allowed []string, empty bool) (map[string]bool, error) {
	if !empty && len(values) == 0 || len(values) > 1024 {
		return nil, contract.ErrInvalidArgument
	}
	r := map[string]bool{}
	for _, v := range values {
		if r[v] || !slices.Contains(allowed, v) {
			return nil, contract.ErrInvalidArgument
		}
		r[v] = true
	}
	return r, nil
}
func NewRegistry(clients []ClientPolicy, known Catalog) (*Registry, error) {
	if len(clients) < 1 || len(clients) > 128 || known == nil {
		return nil, contract.ErrInvalidArgument
	}
	r := &Registry{map[string]*compiled{}, known}
	for _, input := range clients {
		if !contract.ValidClientID(input.ClientID) || r.clients[input.ClientID] != nil || len(input.Permissions) > 1024 {
			return nil, contract.ErrInvalidArgument
		}
		principals, err := entries(input.Principals, []string{"human", "agent"}, false)
		if err != nil {
			return nil, err
		}
		modes, err := entries(input.Modes, []string{"independent", "delegated", "instructed"}, false)
		if err != nil {
			return nil, err
		}
		admin, err := entries(input.Administration, controls, true)
		if err != nil {
			return nil, err
		}
		if len(admin) > 0 && (!principals["human"] || !modes["independent"]) {
			return nil, contract.ErrInvalidArgument
		}
		rules := map[key]ClientRule{}
		for _, rule := range input.Permissions {
			k := key{rule.Permission, rule.ResourceType}
			if rule.RequiredScope != "" && (!contract.ApplicationScope(rule.RequiredScope) || input.AllGranted || len(principals) != 1 || !principals["human"] || len(modes) != 1 || !modes["independent"] || rule.DelegateWith != "" || rule.RequestWith != "" || rule.RecipientWith != "") {
				return nil, contract.ErrInvalidArgument
			}
			if _, ok := rules[k]; ok || !known(k.permission, k.resourceType) {
				return nil, contract.ErrInvalidArgument
			}
			for _, v := range []string{rule.DelegateWith, rule.RequestWith, rule.RecipientWith} {
				if v != "" && !known(v, "") {
					return nil, contract.ErrInvalidArgument
				}
			}
			rules[k] = rule
		}
		r.clients[input.ClientID] = &compiled{input.AllGranted, principals, modes, admin, rules}
	}
	return r, nil
}
func (r *Registry) ClientsFor(kind string) []string {
	var result []string
	for id, c := range r.clients {
		if c.principals[kind] {
			result = append(result, id)
		}
	}
	slices.Sort(result)
	return result
}
func (r *Registry) Accepts(id, kind, mode string) bool {
	c := r.clients[id]
	return c != nil && c.principals[kind] && (mode == "" || c.modes[mode])
}
func (r *Registry) Control(id, op string) bool {
	if strings.HasPrefix(op, "role.") {
		op = "roles.list"
	}
	c := r.clients[id]
	return c != nil && c.administration[op]
}
func (r *Registry) Rule(id, permission, resourceType string) (ClientRule, bool) {
	return r.RuleWithScopes(id, permission, resourceType, nil)
}
func (r *Registry) RuleWithScopes(id, permission, resourceType string, scopes []string) (ClientRule, bool) {
	c := r.clients[id]
	if c == nil || !r.known(permission, resourceType) {
		return ClientRule{}, false
	}
	if v, ok := c.rules[key{permission, resourceType}]; ok {
		if v.RequiredScope != "" && !slices.Contains(scopes, v.RequiredScope) {
			return ClientRule{}, false
		}
		return v, true
	}
	if c.all {
		return ClientRule{Permission: permission, ResourceType: resourceType}, true
	}
	return ClientRule{}, false
}
