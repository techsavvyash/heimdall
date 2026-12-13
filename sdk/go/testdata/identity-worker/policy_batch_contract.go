package main

import (
	"context"
	"encoding/json"
	"errors"

	h "github.com/techsavvyash/heimdall/sdk/go"
)

func policyBatchContract(ctx context.Context, q request) (record, error) {
	var input struct {
		Config, Manifest json.RawMessage
		Actions          []string
	}
	if err := json.Unmarshal(q.Input, &input); err != nil {
		return nil, err
	}
	var scope struct{ ProductID, Environment string }
	if err := json.Unmarshal(input.Config, &scope); err != nil {
		return nil, err
	}
	credential := func(context.Context) (string, error) { return "fixture", nil }
	app, err := h.New(ctx, input.Config, input.Manifest, h.Options{
		PolicyVersion: "policy-contract-v1",
		Credentials: h.Credentials{
			ClientSecret: credential, OpenFGAKey: credential,
		},
		Storage: h.RuntimeStorage{
			ProductID: scope.ProductID, Environment: scope.Environment,
			Ready: func(context.Context) error { return nil },
			Identity: h.IdentityGate{
				Check:      func(context.Context, h.Identity) (bool, error) { return false, nil },
				Invalidate: func(context.Context, h.IdentityNegative) error { return nil },
			},
			AppendAudit: func(_ context.Context, event map[string]any) (h.AuditReceipt, error) {
				digest, err := h.AuditEventDigest(event)
				return h.AuditReceipt{
					ProductID: event["productId"].(string), Environment: event["environment"].(string),
					EventID: event["eventId"].(string), RecordedAt: int64(event["recordedAt"].(float64)),
					PayloadDigest: digest,
				}, err
			},
		},
	})
	if err != nil {
		return nil, err
	}
	actor, err := app.Tokens().Verify(ctx, q.Raw)
	if err != nil {
		return nil, err
	}
	decisions, err := app.Tenant(q.Workspace).CheckPermissions(ctx, actor, input.Actions)
	if err != nil {
		if decisions != nil {
			return nil, errors.New("permission snapshot returned partial decisions")
		}
		return nil, err
	}
	return record{"decisions": decisions, "operationId": q.Key}, nil
}
