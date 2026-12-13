package sessionsv06

import (
	"context"
	"database/sql"
	"encoding/json"
	"slices"
	"sync"
	"time"

	"github.com/techsavvyash/heimdall/sdk/go/internal/binding"
	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

const cleanupBatchSize = 8

type cleanupProjection struct {
	binding.Scope
	Version     int                   `json:"version"`
	ClientIDs   []string              `json:"clientIds"`
	OperationID string                `json:"operationId,omitempty"`
	FamilyID    string                `json:"familyId,omitempty"`
	Revision    int64                 `json:"revision,omitempty"`
	Attempt     string                `json:"attempt,omitempty"`
	Predecessor string                `json:"predecessor,omitempty"`
	Digest      string                `json:"digest,omitempty"`
	Envelope    string                `json:"envelope,omitempty"`
	Outcome     ProviderCleanupStatus `json:"outcome,omitempty"`
}

type cleanupBatch struct {
	Jobs    []json.RawMessage `json:"jobs"`
	Unknown *bool             `json:"unknown"`
	Waiting *bool             `json:"waiting"`
}

type cleanupJob struct {
	FamilyID  string `json:"familyId"`
	ClientID  string `json:"clientId"`
	Principal string `json:"principal"`
	Revision  int64  `json:"revision"`
	Digest    string `json:"digest"`
	Successor bool   `json:"successor"`
	Uncertain bool   `json:"uncertain"`
}

type cleanupOperation string

const (
	readCleanup      cleanupOperation = "read_refresh_cleanup"
	recordCleanup    cleanupOperation = "record_refresh_cleanup"
	captureSuccessor cleanupOperation = "capture_refresh_successor"
)

func cleanupStorage(ctx context.Context, db *sql.DB, operation cleanupOperation, input cleanupProjection) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	storageError := func() error {
		if err := contract.CheckCancellation(ctx); err != nil {
			return err
		}
		return contract.ErrUnavailable
	}
	input.Version = 1
	encoded, err := json.Marshal(input)
	if err != nil {
		return nil, contract.ErrUnavailable
	}
	tx, err := db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelReadCommitted})
	if err != nil {
		return nil, storageError()
	}
	defer tx.Rollback()
	const settings = "SET LOCAL synchronous_commit='on'; SET LOCAL lock_timeout='4s'; SET LOCAL statement_timeout='4s'"
	if _, err := tx.ExecContext(ctx, settings); err != nil {
		return nil, storageError()
	}
	var result []byte
	if err := tx.QueryRowContext(ctx, "SELECT heimdall_bindings."+string(operation)+"($1::jsonb)", string(encoded)).Scan(&result); err != nil {
		return nil, storageError()
	}
	if err := contract.CheckCancellation(ctx); err != nil {
		return nil, err
	}
	if operation != readCleanup {
		if err := tx.Commit(); err != nil {
			return nil, storageError()
		}
	}
	return result, nil
}

func (r *Runtime) cleanupScope() binding.Scope {
	d := r.deployment
	return binding.Scope{ProductID: d.ProductID, Environment: d.Environment, Issuer: d.Issuer, Audience: d.Audience}
}

func (r *Runtime) readCleanup(ctx context.Context, clients []string, operationID string) (cleanupBatch, error) {
	var batch cleanupBatch
	raw, err := cleanupStorage(ctx, r.db, readCleanup, cleanupProjection{
		Scope: r.cleanupScope(), ClientIDs: clients, OperationID: operationID,
	})
	if err != nil {
		return batch, err
	}
	if json.Unmarshal(raw, &batch) != nil || batch.Unknown == nil || batch.Waiting == nil || batch.Jobs == nil || len(batch.Jobs) > cleanupBatchSize+1 {
		return cleanupBatch{}, contract.ErrUnavailable
	}
	return batch, nil
}

func (r *Runtime) CheckRefreshCleanup(ctx context.Context) error {
	_, err := r.readCleanup(ctx, []string{}, "")
	return err
}

func (r *Runtime) captureSuccessor(ctx context.Context, scope binding.Scope, reserved binding.ReservedRefresh, predecessor, fingerprint, envelope string) error {
	attempt, err := binding.SecretDigest(reserved.Attempt)
	if err != nil {
		return err
	}
	raw, err := cleanupStorage(ctx, r.db, captureSuccessor, cleanupProjection{
		Scope: scope, FamilyID: reserved.FamilyID, Revision: reserved.Revision, Attempt: attempt,
		Predecessor: predecessor, Digest: fingerprint, Envelope: envelope,
	})
	if err != nil {
		return err
	}
	if string(raw) != "true" {
		return contract.ErrUnavailable
	}
	return nil
}

func (r *Runtime) CleanupOperation(ctx context.Context, operationID string) ProviderCleanupStatus {
	clients := make([]string, 0, len(r.clients))
	for client := range r.clients {
		clients = append(clients, client)
	}
	return r.cleanupCommitted(ctx, clients, operationID)
}

func (r *Runtime) CleanupClientOperation(ctx context.Context, clientID, operationID string) ProviderCleanupStatus {
	if _, human := r.clients[clientID]; human {
		return r.cleanupCommitted(ctx, []string{clientID}, operationID)
	}
	if _, agent := r.agentClients[clientID]; agent {
		return ProviderCleanupConfirmed
	}
	return ProviderCleanupPending
}

func (r *Runtime) cleanupCommitted(ctx context.Context, clients []string, operationID string) ProviderCleanupStatus {
	status, err := r.runCleanup(ctx, clients, operationID)
	if err != nil {
		// The local receipt already committed. A replay or maintenance
		// call can still finish the same durable cohort.
		return ProviderCleanupPending
	}
	return status
}

func (r *Runtime) RetryProviderCleanup(ctx context.Context, actor Actor, clientID string) (ProviderCleanupStatus, error) {
	if err := checkContext(ctx); err != nil {
		return "", err
	}
	who, err := r.actor(actor)
	if err != nil {
		return "", err
	}
	if _, err := r.scope(clientID); err != nil {
		return "", err
	}
	allowed, err := r.admin(ctx, who, ManagementRequest{Action: "retryProviderCleanup", Target: clientID})
	if err != nil {
		return "", err
	}
	if !allowed {
		return "", contract.ErrForbidden
	}
	return r.runCleanup(ctx, []string{clientID}, "")
}

func (r *Runtime) runCleanup(ctx context.Context, clients []string, operationID string) (ProviderCleanupStatus, error) {
	if r.options.RevokeRefresh == nil {
		return "", contract.ErrUnavailable
	}
	batch, err := r.readCleanup(ctx, clients, operationID)
	if err != nil {
		return "", err
	}
	results := make([]ProviderCleanupStatus, min(len(batch.Jobs), cleanupBatchSize))
	var workers sync.WaitGroup
	for i := range results {
		workers.Add(1)
		go func() {
			defer workers.Done()
			results[i] = r.cleanRefresh(ctx, clients, batch.Jobs[i])
		}()
	}
	workers.Wait()
	if err := contract.CheckCancellation(ctx); err != nil {
		return "", err
	}
	if *batch.Waiting || len(batch.Jobs) > cleanupBatchSize || slices.Contains(results, ProviderCleanupPending) {
		return ProviderCleanupPending, nil
	}
	if *batch.Unknown || slices.Contains(results, ProviderCleanupUnknown) {
		return ProviderCleanupUnknown, nil
	}
	return ProviderCleanupConfirmed, nil
}

func (r *Runtime) cleanRefresh(ctx context.Context, clients []string, raw json.RawMessage) ProviderCleanupStatus {
	var job cleanupJob
	if json.Unmarshal(raw, &job) != nil || !familyIDPattern.MatchString(job.FamilyID) || !millis(job.Revision) ||
		!slices.Contains(clients, job.ClientID) || (job.Successor && job.Uncertain) {
		return ProviderCleanupPending
	}
	scope, err := r.scope(job.ClientID)
	if err != nil {
		return ProviderCleanupPending
	}
	revision := job.Revision
	if job.Successor {
		revision++
	}
	family := binding.Family{FamilyID: job.FamilyID, Kind: binding.HumanFamily, Revision: revision, Principal: job.Principal}
	stored, err := openTokens(r.options.Cipher, scope, family, raw)
	var outcome ProviderCleanupStatus
	if err == nil && stored.RefreshToken != "" && digest(stored.RefreshToken) == job.Digest {
		_, err = dependency(ctx, func(ctx context.Context) (struct{}, error) {
			return struct{}{}, r.options.RevokeRefresh(ctx, scope, stored.RefreshToken)
		})
		if err == nil {
			outcome = ProviderCleanupConfirmed
			if job.Uncertain {
				outcome = ProviderCleanupUnknown
			}
		}
	}
	result, saveErr := cleanupStorage(ctx, r.db, recordCleanup, cleanupProjection{
		Scope: scope, FamilyID: job.FamilyID, Revision: job.Revision, Digest: job.Digest, Outcome: outcome,
	})
	if outcome == "" || saveErr != nil || string(result) != "true" {
		return ProviderCleanupPending
	}
	return outcome
}
