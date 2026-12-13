package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"net/http"
	"regexp"
	"time"

	h "github.com/techsavvyash/heimdall/sdk/go"
)

type policySource struct{ id string }

func (s policySource) Scan(context.Context, h.ScanOptions) (h.ResourceCandidatePage, error) {
	return h.ResourceCandidatePage{Items: []h.ResourceCandidate{{Resource: h.ResourceSummary{ID: s.id, Name: "Example"}, Position: "1"}}, Exhausted: true}, nil
}
func discoverRecords(ctx context.Context, q request, t *h.Tenant, actor *h.Principal) (any, error) {
	key := make([]byte, 32)
	rand.Read(key)
	opt := h.ResourceDiscoveryOptions{Source: policySource{q.Target}, QueryKey: "current", ActiveKeyID: "lab", Keys: map[string][]byte{"lab": key}}
	if len(q.Input) > 0 {
		var attributes h.Attributes
		if json.Unmarshal(q.Input, &attributes) != nil {
			return nil, h.ErrInvalidArgument
		}
		opt.Conditions = func(_ context.Context, ref h.ResourceDiscoveryRecord, _ *h.Principal) (h.ResourceConditions, error) {
			return h.ResourceConditions{Attributes: attributes, Incarnation: ref.Incarnation}, nil
		}
	}
	d, err := t.NewResourceDiscovery(q.Name, q.Permission, opt)
	if err != nil {
		return nil, err
	}
	page, err := d.List(ctx, actor, h.WorkspaceListOptions{Limit: 5})
	if err != nil {
		return nil, err
	}
	ids := []string{}
	for _, item := range page.Items {
		ids = append(ids, item.ID)
	}
	return record{"ids": ids}, nil
}

type connection struct{ ID, Account, URL, Token string }

var destination = regexp.MustCompile("^http://127[.]0[.]0[.]1:[0-9]+$")

func guardOperation(ctx context.Context, q request, t *h.Tenant, actor *h.Principal) (any, error) {
	var request struct {
		First, Latest h.GuardEffect
		Approved      bool
		Task          string
		Age           int64
	}
	if err := json.Unmarshal(q.Input, &request); err != nil {
		return nil, h.ErrInvalidArgument
	}
	cfg := settings(ctx).Connection
	seen := false
	operation := h.Operation[string, record, record]{
		Action: "invoice.approve",
		Resolve: func(context.Context, string, h.GuardScope) (h.GuardResolution[record], error) {
			effect := request.First
			if seen {
				effect = request.Latest
			}
			seen = true
			return h.GuardResolution[record]{Effect: effect, Delivery: record{"revision": 1}}, nil
		},
		RequireAll: func(r h.GuardResolution[record]) []h.Check {
			return []h.Check{{Permission: "read", Resource: &r.Effect.Resource}}
		},
		Approval: func(_ context.Context, e h.GuardEvidence) (bool, error) {
			return request.Approved && e.Effect.ConnectionID == cfg.ID && e.Effect.AccountID == cfg.Account, nil
		},
		RecentAuthMaxAge: time.Duration(request.Age) * time.Millisecond,
		Execute: func(ctx context.Context, r h.GuardResolution[record], e h.GuardEvidence) (record, error) {
			if !destination.MatchString(cfg.URL) || r.Effect.ConnectionID != cfg.ID || r.Effect.AccountID != cfg.Account {
				return nil, h.ErrForbidden
			}
			body, err := json.Marshal(record{"effect": r.Effect, "operation": e.OperationID})
			if err != nil {
				return nil, err
			}
			req, err := http.NewRequestWithContext(ctx, http.MethodPost, cfg.URL, bytes.NewReader(body))
			if err != nil {
				return nil, err
			}
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("Authorization", "Bearer "+cfg.Token)
			client := http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
			res, err := client.Do(req)
			if err != nil {
				return nil, err
			}
			defer res.Body.Close()
			if res.StatusCode != 204 {
				return nil, h.ErrUnavailable
			}
			return record{"operationId": e.OperationID}, nil
		},
	}
	if request.Task != "" {
		operation.TaskBinding = func(_ context.Context, e h.GuardEvidence) (bool, error) {
			return e.Identity.ExecutionID == request.Task, nil
		}
	}
	return h.Guard(t, operation)(ctx, actor, "", h.GuardRequest{OperationKey: q.Key})
}
