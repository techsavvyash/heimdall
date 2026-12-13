package rolepolicy

import (
	"context"
	"maps"
	"slices"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

func adjustmentEdge(scope Scope, adjustment contract.RoleAdjustmentMapping, before, present bool) Change {
	object := workspace(scope)
	return Change{Tuple: Tuple{User: object + "#" + adjustment.Assignment, Object: object, Relation: adjustment.Relation}, Before: before, Present: present}
}
func (s *Service) customEdge(scope Scope, id, permission string, before, present bool) Change {
	return Change{Tuple: Tuple{
		User: customRole(scope, id) + "#member", Object: workspace(scope), Relation: s.definition.Mapping.CustomPermissions[permission],
	}, Before: before, Present: present}
}
func (s *Service) policyPermissions(permissions []string) ([]string, error) {
	if len(permissions) > len(s.allowed) {
		return nil, contract.ErrInvalidArgument
	}
	result := append([]string{}, permissions...)
	slices.Sort(result)
	for index, p := range result {
		if !slices.Contains(s.allowed, p) || (index > 0 && result[index-1] == p) {
			return nil, contract.ErrInvalidArgument
		}
	}
	return result, nil
}
func selectRole(state *State, id string) *roleRecord {
	for index := range state.Roles {
		if state.Roles[index].ID == id {
			return &state.Roles[index]
		}
	}
	return nil
}
func nameUnclaimed(state *State, label, id string) bool {
	return !slices.ContainsFunc(state.Roles, func(role roleRecord) bool { return role.Name == label && role.ID != id })
}
func (s *Service) Initialize(ctx context.Context, scope Scope, actor string, request Initialization) (Receipt, error) {
	return s.execute(ctx, scope, Authorization{Action: Initialize, Actor: actor}, Request{IdempotencyKey: request.IdempotencyKey}, nil,
		func(_ *State, changes *[]Change, _ string) (string, error) {
			for _, role := range slices.Sorted(maps.Keys(s.definition.Mapping.Adjustments)) {
				pairs := s.definition.Mapping.Adjustments[role]
				for _, permission := range slices.Sorted(maps.Keys(pairs)) {
					adjustment := pairs[permission]
					*changes = append(*changes, adjustmentEdge(scope, adjustment, false, adjustment.Default))
				}
			}
			return "", nil
		})
}

func (s *Service) Set(ctx context.Context, scope Scope, actor string, request Adjustment) (Receipt, error) {
	role, permission, enabled := request.Role, request.Permission, request.Enabled
	adjustment, ok := s.definition.Mapping.Adjustments[role][permission]
	if !ok {
		return Receipt{}, contract.ErrInvalidArgument
	}
	auth := Authorization{Action: Set, Actor: actor, Role: role, Permissions: []string{permission}}
	return s.execute(ctx, scope, auth, request.Request, []any{role, permission, enabled},
		func(state *State, changes *[]Change, _ string) (string, error) {
			before, overridden := state.Switches[role][permission]
			if !overridden {
				before = adjustment.Default
			}
			if enabled && !before {
				if err := s.grant(ctx, scope, actor, []string{permission}); err != nil {
					return "", err
				}
				holds, err := s.ports.HasRole(ctx, scope, actor, role)
				if err != nil {
					return "", err
				}
				if holds {
					return "", contract.ErrForbidden
				}
			}
			if state.Switches[role] == nil {
				state.Switches[role] = map[string]bool{}
			}
			state.Switches[role][permission] = enabled
			*changes = append(*changes, adjustmentEdge(scope, adjustment, before, enabled))
			return "", nil
		})
}

func (s *Service) Create(ctx context.Context, scope Scope, actor string, request CustomRole) (Receipt, error) {
	if len(s.allowed) == 0 || !validLabel(request.Name) {
		return Receipt{}, contract.ErrInvalidArgument
	}
	permissions, err := s.policyPermissions(request.Permissions)
	if err != nil {
		return Receipt{}, err
	}
	auth := Authorization{Action: Create, Actor: actor, Permissions: permissions}
	return s.execute(ctx, scope, auth, request.Request, []any{digest(request.Name), permissions},
		func(state *State, changes *[]Change, id string) (string, error) {
			if len(state.Roles) >= contract.MaxCustomRoles || !nameUnclaimed(state, request.Name, "") {
				return "", contract.ErrConflict
			}
			if err := s.grant(ctx, scope, actor, permissions); err != nil {
				return "", err
			}
			selected := "role_" + id[:32]
			state.Roles = append(state.Roles, roleRecord{Role: Role{ID: selected, Name: request.Name, Permissions: permissions}, Assignments: map[string]int64{}})
			for _, permission := range permissions {
				*changes = append(*changes, s.customEdge(scope, selected, permission, false, true))
			}
			return selected, nil
		})
}

func (s *Service) Update(ctx context.Context, scope Scope, actor string, request RoleUpdate) (Receipt, error) {
	id := request.RoleID
	if len(s.allowed) == 0 || !roleIDPattern.MatchString(id) || (request.Name == nil && request.Permissions == nil) {
		return Receipt{}, contract.ErrInvalidArgument
	}
	var label string
	var fingerprintLabel any
	if request.Name != nil {
		label = *request.Name
		if !validLabel(label) {
			return Receipt{}, contract.ErrInvalidArgument
		}
		fingerprintLabel = digest(label)
	}
	var permissions []string
	if request.Permissions != nil {
		var err error
		permissions, err = s.policyPermissions(request.Permissions)
		if err != nil {
			return Receipt{}, err
		}
	}
	auth := Authorization{Action: Update, Actor: actor, Role: id, Permissions: permissions}
	return s.execute(ctx, scope, auth, request.Request, []any{id, fingerprintLabel, permissions},
		func(state *State, changes *[]Change, _ string) (string, error) {
			selected := selectRole(state, id)
			if selected == nil {
				return "", contract.ErrNotFound
			}
			if label != "" {
				if !nameUnclaimed(state, label, id) {
					return "", contract.ErrConflict
				}
				selected.Name = label
			}
			if permissions != nil {
				if err := s.updatePermissions(ctx, scope, actor, selected, permissions, changes); err != nil {
					return "", err
				}
			}
			return id, nil
		})
}
func (s *Service) updatePermissions(ctx context.Context, scope Scope, actor string, selected *roleRecord, permissions []string, changes *[]Change) error {
	added := []string{}
	for _, p := range permissions {
		if !slices.Contains(selected.Permissions, p) {
			added = append(added, p)
		}
	}
	if len(added) != 0 {
		if err := s.grant(ctx, scope, actor, added); err != nil {
			return err
		}
		current, err := s.generation(ctx, scope, actor)
		if err != nil {
			return err
		}
		if current == 0 {
			return contract.ErrForbidden
		}
		tuple := assignmentTuple(scope, selected.ID, digest(actor), current)
		matched, err := s.ports.Matches(ctx, scope, s.definition.Binding, []Change{{Tuple: tuple, Before: true, Present: true}})
		if err != nil {
			return err
		}
		if matched {
			return contract.ErrForbidden
		}
	}
	union := append(slices.Clone(selected.Permissions), added...)
	for _, permission := range union {
		*changes = append(*changes, s.customEdge(scope, selected.ID, permission,
			slices.Contains(selected.Permissions, permission), slices.Contains(permissions, permission)))
	}
	selected.Permissions = permissions
	return nil
}
func (s *Service) Retire(ctx context.Context, scope Scope, actor string, request Retirement) (Receipt, error) {
	id := request.RoleID
	if len(s.allowed) == 0 || !roleIDPattern.MatchString(id) {
		return Receipt{}, contract.ErrInvalidArgument
	}
	return s.execute(ctx, scope, Authorization{Action: Retire, Actor: actor, Role: id}, request.Request, []any{id},
		func(state *State, changes *[]Change, _ string) (string, error) {
			selected := selectRole(state, id)
			if selected == nil {
				return "", contract.ErrNotFound
			}
			if len(selected.Assignments) != 0 {
				return "", contract.ErrConflict
			}
			for _, permission := range selected.Permissions {
				*changes = append(*changes, s.customEdge(scope, id, permission, true, false))
			}
			state.Roles = slices.DeleteFunc(state.Roles, func(role roleRecord) bool { return role.ID == id })
			return id, nil
		})
}

func (s *Service) Assign(ctx context.Context, scope Scope, actor string, request Assignment) (Receipt, error) {
	return s.assignChange(ctx, scope, actor, request, Assign)
}
func (s *Service) Unassign(ctx context.Context, scope Scope, actor string, request Assignment) (Receipt, error) {
	return s.assignChange(ctx, scope, actor, request, Unassign)
}
func (s *Service) assignChange(ctx context.Context, scope Scope, actor string, request Assignment, action Action) (Receipt, error) {
	id, target := request.RoleID, request.Target
	if len(s.allowed) == 0 || !roleIDPattern.MatchString(id) {
		return Receipt{}, contract.ErrInvalidArgument
	}
	if _, err := contract.DecodeIdentity(target); err != nil {
		return Receipt{}, contract.ErrInvalidArgument
	}
	identity := digest(target)
	auth := Authorization{Action: action, Actor: actor, Role: id, Target: target}
	return s.execute(ctx, scope, auth, request.Request, []any{id, identity},
		func(state *State, changes *[]Change, _ string) (string, error) {
			selected := selectRole(state, id)
			if selected == nil {
				return "", contract.ErrNotFound
			}
			if err := s.assignmentEligibility(ctx, scope, actor); err != nil {
				return "", err
			}
			before := selected.Assignments[identity]
			if action == Unassign {
				if before != 0 {
					*changes = append(*changes, Change{Tuple: assignmentTuple(scope, id, identity, before), Before: true})
					delete(selected.Assignments, identity)
				}
				return id, nil
			}
			if actor == target {
				return "", contract.ErrForbidden
			}
			if err := s.grant(ctx, scope, actor, selected.Permissions); err != nil {
				return "", err
			}
			current, err := s.generation(ctx, scope, target)
			if err != nil {
				return "", err
			}
			if current == 0 {
				return "", contract.ErrNotFound
			}
			if before == 0 && len(selected.Assignments) >= maxAssignments {
				return "", contract.ErrConflict
			}
			if before != 0 && before != current {
				*changes = append(*changes, Change{Tuple: assignmentTuple(scope, id, identity, before), Before: true})
			}
			*changes = append(*changes, Change{Tuple: assignmentTuple(scope, id, identity, current), Before: before == current, Present: true})
			selected.Assignments[identity] = current
			return id, nil
		})
}
func (s *Service) assignmentEligibility(ctx context.Context, scope Scope, actor string) error {
	for _, role := range s.definition.Mapping.AssignmentRoles {
		allowed, err := s.ports.HasRole(ctx, scope, actor, role)
		if err != nil {
			return err
		}
		if allowed {
			return nil
		}
	}
	return contract.ErrForbidden
}
