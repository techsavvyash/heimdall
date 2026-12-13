package contract

import (
	"encoding/json"
	"fmt"
	"maps"
	"slices"
)

const (
	MaxRoleAdjustments   = 32
	MaxCustomPermissions = 24
	MaxCustomRoles       = 32
)

type WorkspaceRoleControls struct {
	EditPredefined       bool                `json:"editPredefined"`
	ProtectedPermissions []string            `json:"protectedPermissions,omitempty"`
	CustomRoles          *CustomRoleControls `json:"customRoles,omitempty"`
}

type CustomRoleControls struct {
	Enabled            bool     `json:"enabled"`
	AllowedPermissions []string `json:"allowedPermissions,omitempty"`
	AssignmentRoles    []string `json:"assignmentRoles,omitempty"`
}

type RolePermissionPolicy struct {
	Mode    string
	Default bool
}

func (p RolePermissionPolicy) MarshalJSON() ([]byte, error) {
	if p.Mode != "adjustable" {
		return json.Marshal(p.Mode)
	}
	return json.Marshal(map[string]bool{"adjustable": true, "default": p.Default})
}

func (p *RolePermissionPolicy) UnmarshalJSON(raw []byte) error {
	var mode string
	if json.Unmarshal(raw, &mode) == nil && (mode == "required" || mode == "forbidden") {
		*p = RolePermissionPolicy{Mode: mode}
		return nil
	}
	var rule map[string]*bool
	if json.Unmarshal(raw, &rule) != nil || len(rule) != 2 || rule["adjustable"] == nil ||
		!*rule["adjustable"] || rule["default"] == nil {
		return ErrInvalidArgument
	}
	*p = RolePermissionPolicy{Mode: "adjustable", Default: *rule["default"]}
	return nil
}

type RoleAdjustmentMapping struct {
	Relation   string `json:"relation"`
	Assignment string `json:"assignment"`
	Default    bool   `json:"default"`
}

type RolePolicyMapping struct {
	Adjustments       map[string]map[string]RoleAdjustmentMapping `json:"adjustments"`
	CustomPermissions map[string]string                           `json:"customPermissions"`
	AssignmentRoles   []string                                    `json:"assignmentRoles"`
}

func compileRolePolicy(manifest Manifest, roles map[string]RoleRelations) (map[string][]string, *RolePolicyMapping, error) {
	controls := manifest.WorkspaceRoleControls
	if controls == nil {
		if manifest.RolePolicy != nil {
			return nil, nil, ErrInvalidArgument
		}
		return nil, nil, nil
	}
	protected := controls.ProtectedPermissions
	known := func(p string) bool { return slices.Contains(manifest.Permissions, p) }
	for _, p := range protected {
		if !known(p) {
			return nil, nil, ErrInvalidArgument
		}
	}
	mapping := &RolePolicyMapping{
		Adjustments: map[string]map[string]RoleAdjustmentMapping{}, CustomPermissions: map[string]string{},
		AssignmentRoles: []string{},
	}
	if custom := controls.CustomRoles; custom != nil {
		permissions := slices.Clone(custom.AllowedPermissions)
		if len(permissions) > MaxCustomPermissions ||
			(custom.Enabled && (len(permissions) == 0 || len(custom.AssignmentRoles) == 0)) ||
			(!custom.Enabled && (len(permissions) != 0 || len(custom.AssignmentRoles) != 0)) {
			return nil, nil, ErrInvalidArgument
		}
		slices.Sort(permissions)
		for i, p := range permissions {
			if !known(p) || slices.Contains(protected, p) || (i > 0 && permissions[i-1] == p) {
				return nil, nil, ErrInvalidArgument
			}
			mapping.CustomPermissions[p] = fmt.Sprintf("cp_%d", i)
		}
		mapping.AssignmentRoles = append(mapping.AssignmentRoles, custom.AssignmentRoles...)
		slices.Sort(mapping.AssignmentRoles)
		for i, role := range mapping.AssignmentRoles {
			if _, ok := roles[role]; !ok || (i > 0 && role == mapping.AssignmentRoles[i-1]) {
				return nil, nil, ErrInvalidArgument
			}
		}
	}

	fixed := map[string][]string{}
	ordinal := 0
	for _, role := range slices.Sorted(maps.Keys(manifest.RolePolicy)) {
		assignment, ok := roles[role]
		if !ok || role == manifest.OwnerRole {
			return nil, nil, ErrInvalidArgument
		}
		policy := manifest.RolePolicy[role]
		adjustments := map[string]RoleAdjustmentMapping{}
		for _, p := range slices.Sorted(maps.Keys(policy)) {
			rule := policy[p]
			if !known(p) || slices.Contains(manifest.Roles[role], p) {
				return nil, nil, ErrInvalidArgument
			}
			switch rule.Mode {
			case "required":
				fixed[role] = append(fixed[role], p)
			case "forbidden":
			case "adjustable":
				if slices.Contains(protected, p) || ordinal >= MaxRoleAdjustments {
					return nil, nil, ErrInvalidArgument
				}
				if controls.EditPredefined {
					adjustments[p] = RoleAdjustmentMapping{fmt.Sprintf("ap_%d", ordinal), assignment.Assignment, rule.Default}
				} else if rule.Default {
					fixed[role] = append(fixed[role], p)
				}
				ordinal++
			default:
				return nil, nil, ErrInvalidArgument
			}
		}
		if len(adjustments) != 0 {
			mapping.Adjustments[role] = adjustments
		}
	}
	return fixed, mapping, nil
}

func directRoleRelation(kind, relation string) map[string]any {
	return map[string]any{"directly_related_user_types": []any{map[string]any{"type": kind, "relation": relation}}}
}

func customRoleTypes() []any {
	direct := map[string]any{"this": map[string]any{}}
	return []any{
		map[string]any{
			"type": "workspace_role", "relations": map[string]any{"member": direct},
			"metadata": map[string]any{"relations": map[string]any{"member": directRoleRelation("role_membership", "identity")}},
		},
		map[string]any{
			"type": "role_membership", "relations": map[string]any{"identity": direct},
			"metadata": map[string]any{"relations": map[string]any{"identity": map[string]any{
				"directly_related_user_types": []any{map[string]any{"type": "user"}},
			}}},
		},
	}
}
