package modelbinding

import (
	"context"
	"maps"
	"slices"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

func (p *PinnedModel) PlanOwnerChange(ctx context.Context, ownerRole string, i contract.Intent, recovering bool) (func(context.Context, string) error, error) {
	if !contract.IsOwnerChange(i.Kind) || contract.ValidateIntent(i) != nil {
		return nil, contract.ErrInvalidArgument
	}
	verified, err := p.Verify(ctx)
	if err != nil {
		return nil, err
	}
	ownerRoleRelations, err := verified.Role(ownerRole)
	if err != nil {
		return nil, err
	}
	owner := ownerRoleRelations.Assignment
	if !recovering && i.Kind != "import_owner" {
		actor, _ := contract.EncodeIdentity(i.Actor.Issuer, i.Actor.Subject)
		allowed, err := p.CheckRole(ctx, actor, i.WorkspaceID, ownerRole)
		if err != nil {
			return nil, err
		}
		if !allowed {
			return nil, contract.ErrForbidden
		}
	}
	user, _ := contract.EncodeIdentity(i.Target.Issuer, i.Target.Subject)
	current, err := p.directMembership(ctx, user, i.WorkspaceID)
	if err != nil {
		return nil, err
	}
	next := maps.Clone(current)
	switch i.Kind {
	case "grant_owner", "import_owner":
		if i.Kind == "grant_owner" && !current["member"] {
			return nil, contract.ErrNotFound
		}
		next["member"], next[owner] = true, true
	default:
		if !recovering && (!current["member"] || !current[owner]) {
			return nil, contract.ErrConflict
		}
		if current[owner] {
			other, err := p.otherOwner(ctx, i, user, owner)
			if err != nil {
				return nil, err
			}
			if !other {
				return nil, contract.ErrConflict
			}
		}
		if i.Kind == "remove_owner" {
			clear(next)
		} else {
			delete(next, owner)
		}
	}
	var writes, deletes []string
	for _, relation := range slices.Sorted(maps.Keys(next)) {
		if !current[relation] {
			writes = append(writes, relation)
		}
	}
	for _, relation := range slices.Sorted(maps.Keys(current)) {
		if !next[relation] && relation != owner {
			deletes = append(deletes, relation)
		}
	}
	if current[owner] && !next[owner] {
		deletes = append(deletes, owner)
	}
	return func(operation context.Context, operationID string) error {
		unknown := contract.NewError(contract.OutcomeUnknown, operationID)
		remaining := deletes
		for len(remaining) > 100 {
			if err := p.writeDirectMembership(operation, user, i.WorkspaceID, nil, remaining[:100]); err != nil {
				return unknown
			}
			remaining = remaining[100:]
		}
		if err := p.writeDirectMembership(operation, user, i.WorkspaceID, writes, remaining); err != nil {
			return unknown
		}
		observed, err := p.directMembership(operation, user, i.WorkspaceID)
		if err != nil || !maps.Equal(observed, next) {
			return unknown
		}
		return nil
	}, nil
}

func (p *PinnedModel) otherOwner(ctx context.Context, i contract.Intent, target, relation string) (bool, error) {
	cursors := map[string]bool{}
	cursor := ""
	for {
		users, next, err := p.readDirectPrincipals(ctx, i.WorkspaceID, relation, cursor)
		if err != nil {
			return false, err
		}
		for _, user := range users {
			if user == target {
				continue
			}
			identity, err := contract.DecodeIdentity(user)
			if err != nil {
				return false, err
			}
			if identity.Issuer != i.Target.Issuer {
				continue
			}
			relations, err := p.directMembership(ctx, user, i.WorkspaceID)
			if err != nil {
				return false, err
			}
			if relations["member"] && relations[relation] {
				return true, nil
			}
		}
		if next == "" {
			return false, nil
		}
		if cursors[next] {
			return false, contract.ErrUnavailable
		}
		cursors[next], cursor = true, next
	}
}
