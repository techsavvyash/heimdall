package modelbinding

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

func correlatedResults(raw []byte, ids []string) ([]bool, error) {
	body, err := contract.DecodeObjectJSON(raw)
	result, ok := body["result"].(map[string]any)
	if err != nil || !ok || len(body) != 1 || len(result) != len(ids) {
		return nil, contract.ErrUnavailable
	}
	decisions := make([]bool, len(ids))
	for i, id := range ids {
		item, ok := result[id].(map[string]any)
		if !ok || len(item) != 1 {
			return nil, contract.ErrUnavailable
		}
		if decisions[i], ok = item["allowed"].(bool); !ok {
			return nil, contract.ErrUnavailable
		}
	}
	return decisions, nil
}

// CheckBatch performs exactly one provider request. The caller holds the
// original deadline and audit parent across all chunks.
func (p *PinnedModel) CheckBatch(ctx context.Context, user, workspace string, permissions []string) ([]bool, error) {
	if err := contract.CheckCancellation(ctx); err != nil {
		return nil, err
	}
	if len(permissions) < 1 || len(permissions) > 50 {
		return nil, contract.ErrInvalidArgument
	}
	extra, err := p.membership(ctx, user, workspace)
	if err != nil {
		return nil, err
	}
	seen := make(map[string]bool, len(permissions))
	ids := make([]string, len(permissions))
	checks := make([]map[string]any, len(permissions))
	for i, permission := range permissions {
		relation, found := p.compiled.Permissions[permission]
		if !found || seen[permission] {
			return nil, contract.ErrInvalidArgument
		}
		seen[permission] = true
		var id [16]byte
		rand.Read(id[:])
		ids[i] = hex.EncodeToString(id[:])
		checks[i] = map[string]any{"tuple_key": map[string]string{"object": "workspace:" + workspace, "user": user, "relation": relation}, "correlation_id": ids[i]}
		if extra != nil {
			checks[i]["contextual_tuples"] = map[string]any{"tuple_keys": []contract.GraphTuple{*extra}}
		}
	}
	payload, err := json.Marshal(map[string]any{"checks": checks, "authorization_model_id": p.config.ModelID, "consistency": "HIGHER_CONSISTENCY"})
	if err != nil {
		return nil, contract.ErrUnavailable
	}
	raw, err := p.request(ctx, "POST", "/batch-check", payload, 65536)
	if err != nil {
		return nil, err
	}
	if err = contract.CheckCancellation(ctx); err != nil {
		return nil, err
	}
	return correlatedResults(raw, ids)
}
