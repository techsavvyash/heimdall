package modelbinding

import (
	"context"
	"encoding/json"
	"strings"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

// MembershipContext supplies the active membership generation from the SDK's
// bound store. Never accept contextual tuples from the transport.
type MembershipContext func(ctx context.Context, user, workspace string) (*contract.GraphTuple, error)

func (p *PinnedModel) BindMembership(fn MembershipContext) error {
	if fn == nil || p.membershipContext != nil || p.compiled.RolePolicy == nil {
		return contract.ErrInvalidArgument
	}
	p.membershipContext = fn
	return nil
}

func (p *PinnedModel) membership(ctx context.Context, user, workspace string) (*contract.GraphTuple, error) {
	if p.compiled.RolePolicy == nil || len(p.compiled.RolePolicy.CustomPermissions) == 0 {
		return nil, nil
	}
	if p.membershipContext == nil {
		return nil, contract.ErrUnavailable
	}
	extra, err := p.membershipContext(ctx, user, workspace)
	if err != nil {
		return nil, err
	}
	if extra != nil && (extra.User != user || extra.Relation != "identity" || !strings.HasPrefix(extra.Object, "role_membership:v1.")) {
		return nil, contract.ErrUnavailable
	}
	return extra, nil
}

// HasTuple tests an explicit stored edge. Effective, inherited permissions are
// not sufficient evidence of a completed write.
func (p *PinnedModel) HasTuple(ctx context.Context, tuple contract.GraphTuple) (bool, error) {
	body, err := json.Marshal(map[string]any{"tuple_key": tuple, "page_size": 2, "consistency": "HIGHER_CONSISTENCY"})
	if err != nil {
		return false, contract.ErrInvalidArgument
	}
	raw, err := p.request(ctx, "POST", "/read", body, 65536)
	if err != nil {
		return false, err
	}
	return exactTuple(raw, tuple)
}

func exactTuple(raw []byte, tuple contract.GraphTuple) (bool, error) {
	page, err := contract.DecodeCollectionJSON(raw)
	rows, ok := page["tuples"].([]any)
	if err != nil || !ok || len(rows) > 1 || page["continuation_token"] != "" {
		return false, contract.ErrUnavailable
	}
	if len(rows) == 0 {
		return false, nil
	}
	row, _ := rows[0].(map[string]any)
	key, _ := row["key"].(map[string]any)
	if key["user"] != tuple.User || key["object"] != tuple.Object || key["relation"] != tuple.Relation || key["condition"] != nil {
		return false, contract.ErrUnavailable
	}
	return true, nil
}
func (p *PinnedModel) CheckTuple(ctx context.Context, tuple contract.GraphTuple) (bool, error) {
	return p.checkObject(ctx, tuple.User, tuple.Object, tuple.Relation, "", "")
}
func (p *PinnedModel) WriteTuples(ctx context.Context, writes, deletes []contract.GraphTuple) error {
	if len(writes)+len(deletes) > 100 || len(writes)+len(deletes) == 0 {
		return contract.ErrInvalidArgument
	}
	input := map[string]any{"authorization_model_id": p.config.ModelID}
	if len(writes) > 0 {
		input["writes"] = map[string]any{"tuple_keys": writes}
	}
	if len(deletes) > 0 {
		input["deletes"] = map[string]any{"tuple_keys": deletes}
	}
	body, err := json.Marshal(input)
	if err != nil {
		return contract.ErrInvalidArgument
	}
	raw, err := p.request(ctx, "POST", "/write", body, 65536)
	if err != nil {
		return err
	}
	if reply, err := contract.DecodeObjectJSON(raw); err != nil || len(reply) != 0 {
		return contract.ErrUnavailable
	}
	return nil
}
