package auditflow

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"slices"
	"time"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
	"github.com/techsavvyash/heimdall/sdk/go/internal/identity"
)

type PermissionDecision struct {
	Permission string `json:"permission"`
	Allowed    bool   `json:"allowed"`
}
type SnapshotState struct {
	Active   bool
	Revision string
}
type SnapshotSource struct {
	Model              string
	Version, BatchSize int
	Actions            []string
	State              func(context.Context, string) (SnapshotState, error)
	Batch              func(context.Context, string, string, []string) ([]bool, error)
}

func (a *Authentication) Snapshot(ctx context.Context, p *identity.Principal, tenant string, source SnapshotSource, requested []string, list bool) ([]PermissionDecision, error) {
	if source.BatchSize < 1 || source.BatchSize > 50 || len(requested) > 256 {
		return nil, contract.ErrInvalidArgument
	}
	action := "permissions.check"
	actions := slices.Clone(requested)
	if list {
		action = "permissions.list"
		actions = slices.Clone(source.Actions)
		slices.Sort(actions)
	}
	seen := make(map[string]bool, len(actions))
	for _, name := range actions {
		if seen[name] || !slices.Contains(source.Actions, name) {
			return nil, contract.ErrInvalidArgument
		}
		seen[name] = true
	}
	var out []PermissionDecision
	ok, err := a.checkTargetPermission(ctx, p, tenant, action, source.Model, source.Version, "", nil, false, func(op context.Context, parent string) (bool, error) {
		answers := make(map[string]bool, len(actions))
		requests := make([]map[string]any, 0, len(actions))
		var request [16]byte
		rand.Read(request[:])
		before, failure := source.State(op, tenant)
		if failure != nil {
			return false, failure
		}
		for _, name := range actions {
			if failure = contract.CheckCancellation(op); failure != nil {
				break
			}
			item := a.permissionRequest(p, tenant, name, source.Model, source.Version, parent, nil)
			if before.Revision != "" {
				item["attributes"] = map[string]any{"workspaceRevision": before.Revision}
			}
			var id [32]byte
			rand.Read(id[:])
			item["requestId"] = hex.EncodeToString(request[:])
			item["eventId"] = hex.EncodeToString(id[:16])
			item["decisionId"] = hex.EncodeToString(id[16:])
			if failure = a.writer.commit(item); failure != nil {
				break
			}
			requests = append(requests, item)
		}
		if failure == nil {
			failure = a.snapshotAnswers(op, p, tenant, source, actions, answers, before)
		}
		results := make([]PermissionDecision, 0, len(actions))
		// Bound finalization for the entire batch including work after cancellation.
		finalize := time.Now().Add(5 * time.Second)
		receiptFailure := false
		for _, item := range requests {
			if !time.Now().Before(finalize) {
				receiptFailure = true
				break
			}
			name := item["permission"].(string)
			allowed, completed := answers[name]
			var cause error
			if !completed {
				if failure == nil {
					failure = contract.ErrUnavailable
				}
				cause = failure
			}
			if e := a.writer.finish(item, allowed, cause); errors.Is(e, contract.ErrAuditUnavailable) {
				receiptFailure = true
			}
			results = append(results, PermissionDecision{Permission: name, Allowed: allowed})
		}
		if receiptFailure {
			return false, contract.ErrAuditUnavailable
		}
		if failure != nil {
			return false, failure
		}
		if e := contract.CheckCancellation(op); e != nil {
			return false, e
		}
		out = results
		return true, nil
	}, identity.BusinessTarget{})
	if err != nil {
		return nil, err
	}
	if !ok {
		return nil, contract.ErrForbidden
	}
	return out, nil
}

func (a *Authentication) snapshotAnswers(ctx context.Context, p *identity.Principal, tenant string, source SnapshotSource, actions []string, answers map[string]bool, before SnapshotState) error {
	user, err := contract.EncodeIdentity(p.Identity().Issuer, p.Identity().Subject)
	if err != nil {
		return err
	}
	eligible := make([]string, 0, len(actions))
	for _, name := range actions {
		if !before.Active || !a.clientAllows(p, tenant, name, []identity.BusinessTarget{{Permission: name}}) {
			answers[name] = false
		} else {
			eligible = append(eligible, name)
		}
	}
	if task := identity.ExecutionOf(p); task != nil {
		// A grant chain can narrow an executor's own permissions. Never consult
		// independent grants as a fallback when the task refuses a target.
		for _, name := range eligible {
			value, err := task.Allows(ctx, identity.BusinessTarget{Permission: name})
			if err != nil {
				return err
			}
			answers[name] = value
		}
	} else {
		for chunk := range slices.Chunk(eligible, source.BatchSize) {
			if err := contract.CheckCancellation(ctx); err != nil {
				return err
			}
			values, err := source.Batch(ctx, user, tenant, chunk)
			if err != nil {
				return err
			}
			if len(values) != len(chunk) {
				return contract.ErrUnavailable
			}
			for i, name := range chunk {
				answers[name] = values[i]
			}
		}
	}
	after, err := source.State(ctx, tenant)
	if err != nil {
		return err
	}
	if after != before {
		return contract.ErrUnavailable
	}
	return contract.CheckCancellation(ctx)
}
