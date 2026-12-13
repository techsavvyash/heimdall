package modelbinding

import (
	"context"
	"encoding/json"
	"slices"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

type membershipTuple struct {
	User     string `json:"user"`
	Object   string `json:"object"`
	Relation string `json:"relation,omitempty"`
}

func (p *PinnedModel) CheckDelegation(ctx context.Context, user, workspace, role string) (bool, error) {
	relations, err := contract.ResolveRoleRelations(p.compiled, role)
	if err != nil {
		return false, err
	}
	return p.checkRelation(ctx, user, workspace, relations.Delegate)
}

func (p *PinnedModel) directMembership(ctx context.Context, user, workspace string) (map[string]bool, error) {
	object := "workspace:" + workspace
	known := map[string]bool{"member": true}
	for _, role := range p.compiled.Roles {
		known[role.Assignment] = true
	}
	result := map[string]bool{}
	cursor := ""
	for range 2 {
		body := map[string]any{"tuple_key": membershipTuple{User: user, Object: object},
			"consistency": "HIGHER_CONSISTENCY", "page_size": 100}
		if cursor != "" {
			body["continuation_token"] = cursor
		}
		request, _ := json.Marshal(body)
		raw, err := p.request(ctx, "POST", "/read", request, 1<<20)
		if err != nil {
			return nil, err
		}
		var page struct {
			Tuples *[]struct {
				Key struct {
					membershipTuple
					Condition any `json:"condition"`
				}
			}
			Continuation json.RawMessage `json:"continuation_token"`
		}
		if json.Unmarshal(raw, &page) != nil || page.Tuples == nil || len(*page.Tuples) > 100 {
			return nil, contract.ErrUnavailable
		}
		for _, row := range *page.Tuples {
			key := row.Key
			if key.Object != object || key.User != user || !known[key.Relation] || result[key.Relation] || key.Condition != nil {
				return nil, contract.ErrUnavailable
			}
			result[key.Relation] = true
		}
		var next string
		if len(page.Continuation) > 0 && (page.Continuation[0] != '"' || json.Unmarshal(page.Continuation, &next) != nil) {
			return nil, contract.ErrUnavailable
		}
		if next == "" {
			return result, nil
		}
		if len(*page.Tuples) == 0 || next == cursor {
			return nil, contract.ErrUnavailable
		}
		cursor = next
	}
	return nil, contract.ErrUnavailable
}

func (p *PinnedModel) writeDirectMembership(ctx context.Context, user, workspace string, writes, deletes []string) error {
	if len(writes)+len(deletes) == 0 {
		return nil
	}
	request := map[string]any{"authorization_model_id": p.config.ModelID}
	for kind, relations := range map[string][]string{"writes": writes, "deletes": deletes} {
		if len(relations) == 0 {
			continue
		}
		tuples := make([]membershipTuple, 0, len(relations))
		for _, relation := range relations {
			tuples = append(tuples, membershipTuple{user, "workspace:" + workspace, relation})
		}
		request[kind] = map[string]any{"tuple_keys": tuples}
	}
	body, _ := json.Marshal(request)
	raw, err := p.request(ctx, "POST", "/write", body, 65536)
	if err != nil {
		return err
	}
	var reply map[string]any
	if json.Unmarshal(raw, &reply) != nil || reply == nil {
		return contract.ErrUnavailable
	}
	return nil
}

func (p *PinnedModel) ReadDirectMembers(ctx context.Context, workspace, cursor string) ([]string, string, error) {
	return p.readDirectPrincipals(ctx, workspace, "member", cursor)
}

// DirectoryCandidates pages one of the two direct membership relations in a workspace.
func (p *PinnedModel) DirectoryCandidates(ctx context.Context, workspace, ownerRole, phase, cursor string, limit int) ([]string, string, error) {
	relation := "member"
	if phase == "owners" {
		relation = p.compiled.Roles[ownerRole].Assignment
	}
	return p.readPrincipals(ctx, workspace, relation, cursor, limit, true)
}

// DirectoryMembership rechecks membership and returns currently assigned role names.
func (p *PinnedModel) DirectoryMembership(ctx context.Context, user, workspace, ownerRole string) (member, owner bool, roles []string, err error) {
	current, err := p.directMembership(ctx, user, workspace)
	if err != nil {
		return false, false, nil, err
	}
	roles = make([]string, 0)
	for name, role := range p.compiled.Roles {
		if current[role.Assignment] {
			roles = append(roles, name)
		}
	}
	slices.Sort(roles)
	return current["member"], current[p.compiled.Roles[ownerRole].Assignment], roles, nil
}

func (p *PinnedModel) readDirectPrincipals(ctx context.Context, workspace, relation, cursor string) ([]string, string, error) {
	return p.readPrincipals(ctx, workspace, relation, cursor, 20, false)
}

func (p *PinnedModel) readPrincipals(ctx context.Context, workspace, relation, cursor string, limit int, allowEmpty bool) ([]string, string, error) {
	object := "workspace:" + workspace
	body := map[string]any{"tuple_key": map[string]string{"object": object, "relation": relation},
		"consistency": "HIGHER_CONSISTENCY", "page_size": limit}
	if cursor != "" {
		body["continuation_token"] = cursor
	}
	request, _ := json.Marshal(body)
	raw, err := p.request(ctx, "POST", "/read", request, 1048576)
	if err != nil {
		return nil, "", err
	}
	var page struct {
		Tuples *[]struct {
			Key struct {
				membershipTuple
				Condition any `json:"condition"`
			}
		}
		Continuation json.RawMessage `json:"continuation_token"`
	}
	var next string
	if !contract.ValidJSONUnicode(raw) || json.Unmarshal(raw, &page) != nil || page.Tuples == nil || len(*page.Tuples) > limit ||
		(len(page.Continuation) > 0 && (page.Continuation[0] != '"' || json.Unmarshal(page.Continuation, &next) != nil)) ||
		len(next) > 8192 || (next != "" && (next == cursor || (!allowEmpty && len(*page.Tuples) == 0))) {
		return nil, "", contract.ErrUnavailable
	}
	users := make([]string, 0, len(*page.Tuples))
	seen := make(map[string]bool)
	for _, row := range *page.Tuples {
		key := row.Key
		if key.Object != object || key.Relation != relation || key.User == "" || key.Condition != nil || seen[key.User] {
			return nil, "", contract.ErrUnavailable
		}
		users = append(users, key.User)
		seen[key.User] = true
	}
	return users, next, nil
}
