package modelbinding

import (
	"context"
	"encoding/json"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

// PurgeWorkspace deletes direct tuples on the exact workspace after audited dispatch.
func (p *PinnedModel) PurgeWorkspace(ctx context.Context, workspace, operationID string) error {
	unknown := contract.NewError(contract.OutcomeUnknown, operationID)
	if _, err := p.Verify(ctx); err != nil {
		return unknown
	}
	object := "workspace:" + workspace
	query, _ := json.Marshal(map[string]any{
		"tuple_key": map[string]string{"object": object}, "consistency": "HIGHER_CONSISTENCY", "page_size": 20,
	})
	for {
		if contract.CheckCancellation(ctx) != nil {
			return unknown
		}
		// Each successful deletion changes the result set. Always read its first page.
		raw, err := p.request(ctx, "POST", "/read", query, 1<<20)
		var page struct {
			Tuples *[]struct{ Key membershipTuple }
			Cursor json.RawMessage `json:"continuation_token"`
		}
		if err != nil || json.Unmarshal(raw, &page) != nil || page.Tuples == nil || len(*page.Tuples) > 20 {
			return unknown
		}
		var cursor string
		if len(page.Cursor) > 0 && (page.Cursor[0] != '"' || json.Unmarshal(page.Cursor, &cursor) != nil) {
			return unknown
		}
		if len(*page.Tuples) == 0 {
			if cursor != "" {
				return unknown
			}
			return nil
		}
		keys := make(map[membershipTuple]bool)
		deletes := make([]membershipTuple, 0, len(*page.Tuples))
		for _, row := range *page.Tuples {
			k := row.Key
			if k.Object != object || k.User == "" || k.Relation == "" || keys[k] {
				return unknown
			}
			keys[k] = true
			deletes = append(deletes, k)
		}
		body, _ := json.Marshal(map[string]any{
			"authorization_model_id": p.config.ModelID,
			"deletes":                map[string]any{"tuple_keys": deletes},
		})
		raw, err = p.request(ctx, "POST", "/write", body, 65536)
		var reply map[string]any
		if err != nil || json.Unmarshal(raw, &reply) != nil || reply == nil {
			return unknown
		}
	}
}
