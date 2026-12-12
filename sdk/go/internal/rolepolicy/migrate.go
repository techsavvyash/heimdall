package rolepolicy

import (
	"context"
	"maps"
	"slices"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

func (op Operation) originalBinding() Binding {
	if op.PreviousBinding != nil {
		return *op.PreviousBinding
	}
	return op.Binding
}

func (s *Service) apply(ctx context.Context, scope Scope, op Operation, writes []Change) error {
	if len(writes) == 0 {
		return nil
	}
	if op.PreviousBinding == nil {
		return s.ports.Apply(ctx, scope, op.Binding, writes)
	}
	var deletes, adds []Change
	for _, change := range writes {
		if change.Present {
			adds = append(adds, change)
		} else {
			deletes = append(deletes, change)
		}
	}
	if len(deletes) != 0 {
		if err := s.ports.Apply(ctx, scope, *op.PreviousBinding, deletes); err != nil {
			return err
		}
	}
	if len(adds) != 0 {
		return s.ports.Apply(ctx, scope, op.Binding, adds)
	}
	return nil
}

func activeEdges(scope Scope, state *State) (map[string]Tuple, error) {
	edges := map[string]Tuple{}
	add := func(tuple Tuple) { edges[tuple.Object+"|"+tuple.Relation+"|"+tuple.User] = tuple }
	for role, pairs := range state.Mapping.Adjustments {
		for permission, adjustment := range pairs {
			enabled, overridden := state.Switches[role][permission]
			if (overridden && enabled) || (!overridden && adjustment.Default) {
				add(adjustmentEdge(scope, adjustment, true, true).Tuple)
			}
		}
	}
	for _, role := range state.Roles {
		for _, permission := range role.Permissions {
			relation, ok := state.Mapping.CustomPermissions[permission]
			if !ok {
				return nil, contract.ErrUnavailable
			}
			add(Tuple{Object: workspace(scope), Relation: relation, User: customRole(scope, role.ID) + "#member"})
		}
	}
	return edges, nil
}

func (s *Service) Migrate(ctx context.Context, scope Scope, actor string, request Migration) (Receipt, error) {
	if !token(request.Proof, 128) {
		return Receipt{}, contract.ErrInvalidArgument
	}
	binding := s.definition.Binding
	payload := []any{binding.StoreID, binding.ModelID, binding.ModelHash, binding.ManifestVersion}
	return s.executeRequest(ctx, scope, Authorization{Action: Migrate, Actor: actor}, request.Request, request.Proof, payload,
		func(state *State, changes *[]Change, _ string) (string, error) {
			for _, role := range state.Roles {
				if len(s.allowed) == 0 || slices.ContainsFunc(role.Permissions, func(permission string) bool {
					return !slices.Contains(s.allowed, permission)
				}) {
					return "", contract.ErrConflict
				}
			}
			previous, err := activeEdges(scope, state)
			if err != nil {
				return "", err
			}

			retained := map[string]map[string]bool{}
			for role, pairs := range state.Switches {
				for permission, enabled := range pairs {
					if _, ok := s.definition.Mapping.Adjustments[role][permission]; !ok {
						continue
					}
					if retained[role] == nil {
						retained[role] = map[string]bool{}
					}
					retained[role][permission] = enabled
				}
			}
			state.Switches, state.Defaults, state.Mapping = retained, clonePairs(s.defaults), s.definition.Mapping
			wanted, err := activeEdges(scope, state)
			if err != nil {
				return "", err
			}
			keys := slices.AppendSeq(slices.Collect(maps.Keys(previous)), maps.Keys(wanted))
			slices.Sort(keys)
			for _, key := range slices.Compact(keys) {
				old, before := previous[key]
				desired, present := wanted[key]
				if before == present {
					continue
				}
				if !present {
					desired = old
				}
				*changes = append(*changes, Change{Tuple: desired, Before: before, Present: present})
			}
			return "", nil
		})
}
