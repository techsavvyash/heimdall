package heimdall_test

import (
	"context"
	"errors"
	"maps"
	"slices"
	"testing"
	"time"

	heimdall "github.com/techsavvyash/heimdall/sdk/go"
	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
	"github.com/techsavvyash/heimdall/sdk/go/internal/postgres"
)

func TestSnapshotBatchAudit(t *testing.T) {
	f := snapshotFixture(t)
	tests := []struct {
		name            string
		failure         error
		batches, checks int
	}{
		{name: "success", batches: 2, checks: len(f.Chunks)},
		{name: "provider", failure: heimdall.ErrUnavailable, batches: 2, checks: 2},
		{name: "requested receipt count", failure: heimdall.ErrAuditUnavailable, batches: 1},
		{name: "requested receipt order", failure: heimdall.ErrAuditUnavailable, batches: 1},
		{name: "completed receipt digest", failure: heimdall.ErrAuditUnavailable, batches: 2, checks: len(f.Chunks)},
		{name: "completed port failure", failure: heimdall.ErrAuditUnavailable, batches: 2, checks: len(f.Chunks)},
		{name: "cancelled", failure: heimdall.ErrCancelled, batches: 2},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			h := setupRuntime(t, "snapshots")
			h.options.PermissionBatchSize = f.BatchSize
			h.options.Storage.Managed = &heimdall.ManagedStorage{
				Source: func(heimdall.Identity) heimdall.WorkspaceSource { return nil },
				Allows: func(context.Context, string) (bool, error) { return true, nil },
				Workspace: func(context.Context, string) (*postgres.ManagedWorkspace, error) {
					return &postgres.ManagedWorkspace{Revision: "17", WorkspaceRecord: contract.WorkspaceRecord{Lifecycle: "active"}}, nil
				},
			}
			if tt.name == "provider" {
				h.providerFault.Store("second")
			}
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			groups := make(chan []map[string]any, 3)
			h.options.Storage.AppendAuditBatch = func(writeContext context.Context, events []map[string]any) ([]heimdall.AuditReceipt, error) {
				if _, ok := writeContext.Deadline(); !ok || writeContext.Err() != nil {
					t.Error("expected bounded live audit context")
				}
				// Mutating the port's input must never alter retained SDK evidence.
				recorded := make([]map[string]any, len(events))
				receipts := make([]heimdall.AuditReceipt, len(events))
				for i, event := range events {
					digest, err := heimdall.AuditEventDigest(event)
					if err != nil {
						return nil, err
					}
					receipts[i] = heimdall.AuditReceipt{
						ProductID: event["productId"].(string), Environment: event["environment"].(string),
						EventID: event["eventId"].(string), RecordedAt: int64(event["recordedAt"].(float64)), PayloadDigest: digest,
					}
					recorded[i] = maps.Clone(event)
					recorded[i]["attributes"] = maps.Clone(event["attributes"].(map[string]any))
					event["attributes"].(map[string]any)["workspaceRevision"] = "999"
				}
				groups <- recorded
				if events[0]["outcome"] == "requested" {
					switch tt.name {
					case "requested receipt count":
						return receipts[:1], nil
					case "requested receipt order":
						receipts[0], receipts[1] = receipts[1], receipts[0]
					case "cancelled":
						cancel()
					}
				} else {
					switch tt.name {
					case "completed receipt digest":
						receipts[0].PayloadDigest = receipts[1].PayloadDigest
					case "completed port failure":
						return nil, errors.New("storage offline")
					}
				}
				return receipts, nil
			}
			client, err := heimdall.New(ctx, h.config, h.manifest, h.options)
			if err != nil {
				t.Fatal(err)
			}
			actor, err := client.Tokens().Verify(ctx, h.token)
			if err != nil {
				t.Fatal(err)
			}
			got, err := client.Tenant("acme").Permissions(ctx, actor)
			if !errors.Is(err, tt.failure) || (tt.failure != nil && got != nil) || (tt.failure == nil && !slices.Equal(got, f.Allowed)) {
				t.Fatal(got, err)
			}
			if int(h.checks.Load()) != tt.checks {
				t.Fatal("unexpected graph checks", h.checks.Load())
			}
			var requests []map[string]any
			for i := range tt.batches {
				var events []map[string]any
				select {
				case events = <-groups:
				case <-time.After(time.Second):
					t.Fatal("missing child audit batch", i)
				}
				if len(events) != len(f.Permissions) {
					t.Fatal("incomplete child audit batch", len(events))
				}
				if i == 0 {
					requests = events
				}
				for j, event := range events {
					if event["attributes"].(map[string]any)["workspaceRevision"] != "17" {
						t.Fatal("workspace revision lost", event)
					}
					if i == 0 {
						if event["outcome"] != "requested" {
							t.Fatal("missing child intent", event)
						}
						continue
					}
					if _, err := contract.BindAuditDecision(event["productId"].(string), event["environment"].(string), []map[string]any{requests[j], event}); err != nil {
						t.Fatal("could not pair child receipts", err)
					}
					outcome := "deny"
					if slices.Contains(f.Allowed, event["permission"].(string)) {
						outcome = "allow"
					}
					if tt.name == "provider" && j >= f.BatchSize {
						outcome = "unavailable"
					}
					if tt.name == "cancelled" {
						outcome = "cancelled"
					}
					if event["outcome"] != outcome {
						t.Fatal("unexpected outcome", event["outcome"], outcome)
					}
				}
			}
			h.mu.Lock()
			defer h.mu.Unlock()
			if len(groups) != 0 || len(h.events) != 3 {
				t.Fatal("unexpected or individual child writes", len(h.events), len(groups))
			}
		})
	}
}
