package postgres

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"os"
	"slices"
	"strings"
	"testing"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

func retainedSnapshotRequests(t *testing.T) []map[string]any {
	t.Helper()
	f := capacityWritesData(t)
	var group [16]byte
	rand.Read(group[:])
	id := hex.EncodeToString(group[:])
	requests := make([]map[string]any, 2)
	for i, permission := range []string{"invoice.view", "invoice.approve"} {
		event := maps.Clone(f.Request)
		delete(event, "operationId")
		event["eventId"] = id + "-request-" + strings.TrimPrefix(permission, "invoice.")
		event["decisionId"] = id + "-" + strings.TrimPrefix(permission, "invoice.")
		event["parentDecisionId"] = id
		event["requestId"] = id
		event["target"] = map[string]any{"type": "workspace", "id": event["tenantId"]}
		event["attributes"] = map[string]any{"workspaceRevision": "3"}
		event["action"], event["permission"] = permission, permission
		requests[i] = event
	}
	return requests
}

func TestRetainedSnapshotBatchValidatesAllChildrenBeforeIO(t *testing.T) {
	// Accessing this port's absent pool would panic if validation opened a
	// transaction. The second entry is malformed in each case.
	port := &RetainedRuntimeAudit{audit: &Audit{product: "ledger", environment: "production", validate: contract.ValidateAuditShape}}
	for _, key := range []string{"parentDecisionId", "requestId", "target", "source", "actor", "attributes", "outcome"} {
		t.Run(key, func(t *testing.T) {
			events := retainedSnapshotRequests(t)
			events[1][key] = nil
			if got, err := port.AppendSnapshotBatch(t.Context(), events); got != nil || !errors.Is(err, contract.ErrInvalidArgument) {
				t.Fatal(got, err)
			}
		})
	}
	for _, key := range []string{"eventId", "decisionId"} {
		t.Run("duplicate "+key, func(t *testing.T) {
			events := retainedSnapshotRequests(t)
			events[1][key] = events[0][key]
			if got, err := port.AppendSnapshotBatch(t.Context(), events); got != nil || !errors.Is(err, contract.ErrInvalidArgument) {
				t.Fatal(got, err)
			}
		})
	}
	if got, err := port.AppendSnapshotBatch(t.Context(), make([]map[string]any, 257)); got != nil || !errors.Is(err, contract.ErrInvalidArgument) {
		t.Fatal(got, err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if got, err := port.AppendSnapshotBatch(ctx, retainedSnapshotRequests(t)); got != nil || !errors.Is(err, contract.ErrCancelled) {
		t.Fatal(got, err)
	}
}

func TestRetainedSnapshotBatchAtomicCommit(t *testing.T) {
	url := os.Getenv("HEIMDALL_TEST_RETAINED_RUNTIME_URL")
	if url == "" || os.Getenv("HEIMDALL_TEST_RETAINED_RUNTIME_REJECT") == "1" || os.Getenv("HEIMDALL_TEST_RETAINED_RUNTIME_LOSS") == "1" {
		t.Skip("prepared retained runtime PostgreSQL required")
	}
	db, err := sql.Open("postgres", url)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	legacy := backfillPort(t, db, "ledger")
	port, err := NewRetainedRuntimeAudit(db, "ledger", "production", []string{"siem"}, legacy.validate)
	if err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	requests := retainedSnapshotRequests(t)
	tenant := requests[0]["tenantId"].(string)
	if _, err := port.Append(ctx, requests[1]); err != nil {
		t.Fatal(err)
	}
	conflict := maps.Clone(requests[1])
	conflict["recordedAt"] = float64(1002)
	if got, err := port.AppendSnapshotBatch(ctx, []map[string]any{requests[0], conflict}); got != nil || !errors.Is(err, contract.ErrConflict) {
		t.Fatal(got, err)
	}
	if first, err := port.Inspect(ctx, &tenant, requests[0]["eventId"].(string)); first != nil || err != nil {
		t.Fatal("first request survived rollback", first, err)
	}
	check := func(events []map[string]any) {
		t.Helper()
		got, err := port.AppendSnapshotBatch(ctx, events)
		if err != nil || len(got) != len(events) {
			t.Fatal(got, err)
		}
		for i, event := range events {
			digest, err := contract.AuditDigest(event)
			stored, readErr := port.ResolveReceipt(ctx, event)
			if err != nil || readErr != nil || stored == nil || got[i] != *stored || got[i].PayloadDigest != digest {
				t.Fatal(got[i], stored, err, readErr)
			}
		}
		retry, err := port.AppendSnapshotBatch(ctx, events)
		if err != nil || !slices.Equal(got, retry) {
			t.Fatal(retry, err)
		}
	}
	t.Run("roll back quota failure", func(t *testing.T) {
		adminURL := os.Getenv("HEIMDALL_TEST_RETAINED_RUNTIME_ADMIN")
		if adminURL == "" {
			t.Skip("prepared runtime administration required")
		}
		admin, err := sql.Open("postgres", adminURL)
		if err != nil {
			t.Fatal(err)
		}
		defer admin.Close()
		checkRetainedSnapshotCapacityRollback(t, admin, port)
	})
	check(requests)
	completions := retainedSnapshotCompletions(requests)
	bad := maps.Clone(completions[1])
	bad["permission"], bad["action"] = "invoice.delete", "invoice.delete"
	if got, err := port.AppendSnapshotBatch(ctx, []map[string]any{completions[0], bad}); got != nil || !errors.Is(err, contract.ErrAuditUnavailable) {
		t.Fatal(got, err)
	}
	for _, event := range requests {
		if decision, err := port.ReadResolution(ctx, event["decisionId"].(string)); err != nil || decision == nil || decision.State != "pending" {
			t.Fatal("partial completion survived rollback", decision, err)
		}
	}
	check(completions)

	t.Run("maximum group", func(t *testing.T) {
		var fits bool
		err := db.QueryRowContext(t.Context(), `SELECT
p.used_events+p.reserved_events+3*256<=p.event_limit
AND p.used_bytes+p.reserved_bytes+(2*1500000+10000)*256<=p.byte_limit
AND p.used_deliveries+p.reserved_deliveries+65*256<=p.delivery_limit
AND c.used_rows+c.reserved_rows+4*256<=c.row_limit
AND (c.used_rows+c.reserved_rows+4*256)*8192<=c.byte_limit
FROM heimdall_capacity.policy p CROSS JOIN heimdall_retention.capacity c WHERE p.singleton AND c.singleton`).Scan(&fits)
		if err != nil {
			t.Fatal(err)
		}
		if !fits {
			t.Fatal("fixture needs capacity for 256 outstanding authorization decisions")
		}
		requests := make([]map[string]any, contract.MaxAuditSnapshotChildren)
		template := retainedSnapshotRequests(t)[0]
		for i := range requests {
			event := maps.Clone(template)
			event["eventId"] = fmt.Sprintf("%s-%d", template["eventId"], i)
			event["decisionId"] = fmt.Sprintf("%s-%d", template["decisionId"], i)
			permission := fmt.Sprintf("invoice.review_%d", i)
			event["permission"], event["action"] = permission, permission
			requests[i] = event
		}
		for _, phase := range [][]map[string]any{requests, retainedSnapshotCompletions(requests)} {
			receipts, err := port.AppendSnapshotBatch(t.Context(), phase)
			if err != nil || len(receipts) != len(phase) {
				t.Fatal(len(receipts), err)
			}
			for i, receipt := range receipts {
				digest, err := contract.AuditDigest(phase[i])
				if err != nil || receipt.PayloadDigest != digest || receipt.EventID != phase[i]["eventId"] {
					t.Fatal(i, receipt, err)
				}
			}
		}
	})
}

func retainedSnapshotCompletions(requests []map[string]any) []map[string]any {
	completions := make([]map[string]any, len(requests))
	for i, event := range requests {
		completion := maps.Clone(event)
		completion["eventId"] = event["eventId"].(string) + "-complete"
		completion["eventType"] = "heimdall.authorization.completed"
		completion["outcome"] = "allow"
		completions[i] = completion
	}
	return completions
}

func checkRetainedSnapshotCapacityRollback(t *testing.T, admin *sql.DB, port *RetainedRuntimeAudit) {
	t.Helper()
	ctx := t.Context()
	var fixture struct{ Snapshot string }
	raw, err := os.ReadFile("../../../../contracts/fixtures/retained-writes.json")
	if err != nil || json.Unmarshal(raw, &fixture) != nil {
		t.Fatal("retained writes fixture", err)
	}
	var limit, used int64
	if err := admin.QueryRowContext(ctx, "SELECT row_limit,used_rows+reserved_rows FROM heimdall_retention.capacity WHERE singleton").Scan(&limit, &used); err != nil {
		t.Fatal(err)
	}
	// Keep the pinned receipt and live limit in agreement so admission succeeds
	// and the second child's retained identity reservation causes the failure.
	setLimit := func(ceiling int64) error {
		_, err := admin.ExecContext(ctx, `WITH capacity AS (
UPDATE heimdall_retention.capacity SET row_limit=$1 WHERE singleton RETURNING row_limit)
UPDATE heimdall_retention.upgrade u SET row_limit=capacity.row_limit FROM capacity WHERE u.singleton`, ceiling)
		return err
	}
	if err := setLimit(used + 4); err != nil {
		t.Fatal(err)
	}
	defer func() {
		if err := setLimit(limit); err != nil {
			t.Error("restore capacity", err)
		}
	}()
	var before, after string
	if err := admin.QueryRowContext(ctx, fixture.Snapshot).Scan(&before); err != nil {
		t.Fatal(err)
	}
	if got, err := port.AppendSnapshotBatch(ctx, retainedSnapshotRequests(t)); got != nil || !errors.Is(err, contract.ErrAuditUnavailable) {
		t.Fatal(got, err)
	}
	if err := admin.QueryRowContext(ctx, fixture.Snapshot).Scan(&after); err != nil || before != after {
		t.Fatal("failed group changed retained storage", err)
	}
}
