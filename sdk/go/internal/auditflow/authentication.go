package auditflow

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
	"github.com/techsavvyash/heimdall/sdk/go/internal/execution"
	"github.com/techsavvyash/heimdall/sdk/go/internal/identity"
	"time"
)

// Authentication releases identity results only after a matching durable receipt.
type Authentication struct {
	clients        *execution.Registry
	resolveBinding BoundResolver
	verifier       *identity.IdentityVerifier
	writer         *Decision
	policy         string
	releaseWindow  int64
	clientID       string
	tenantSSO      TenantSSOPolicySource
}

func NewAuthentication(config identity.StatusConfig, secret func(context.Context) (string, error), gate identity.Gate, append Append, now func() time.Time, tenantSSO ...TenantSSOPolicySource) (*Authentication, error) {
	writer, err := New(config.ProductID, config.Environment, append, contract.ValidateAuditShape, now)
	if err != nil {
		return nil, err
	}
	verifier, err := identity.NewIdentityVerifier(config, secret, gate, now)
	if err != nil {
		return nil, err
	}
	window := int64(60000)
	if config.FreshnessMs != nil {
		window = *config.FreshnessMs
	}
	if window == 0 {
		window = 5000
	}
	a := &Authentication{verifier: verifier, writer: writer, policy: config.PolicyVersion, releaseWindow: window, clientID: config.ClientID}
	if len(tenantSSO) != 0 {
		a.tenantSSO = tenantSSO[0]
	}
	return a, nil
}

// EnableAuditBatch is called once before the SDK is returned to the application.
func (a *Authentication) EnableAuditBatch(append AppendBatch) error {
	if append == nil || a.writer.appendBatch != nil {
		return contract.ErrInvalidArgument
	}
	a.writer.appendBatch = append
	return nil
}

func (a *Authentication) Owns(p *identity.Principal) bool {
	return a.ownsDecision(p) && !identity.IsOAuth(p)
}

// Only explicit business decisions also admit an OAuth resource actor.
func (a *Authentication) ownsDecision(p *identity.Principal) bool {
	return a.verifier.Owns(p) && (a.resolveBinding == nil || identity.IsSessionBound(p))
}
func (a *Authentication) Verify(ctx context.Context, raw, sessionContext string) (*identity.Principal, error) {
	return a.verify(ctx, func(ctx context.Context) (*identity.Principal, error) {
		if a.resolveBinding != nil {
			return a.resolveSession(ctx, raw, a.clientID, false)
		}
		return a.verifier.Verify(ctx, raw, sessionContext)
	})
}

func (a *Authentication) VerifyMembershipOperator(ctx context.Context, raw string) (*identity.Principal, error) {
	return a.verify(ctx, func(ctx context.Context) (*identity.Principal, error) {
		if a.resolveBinding != nil {
			return a.resolveSession(ctx, raw, a.clientID, false)
		}
		return a.verifier.VerifyMembershipOperator(ctx, raw)
	})
}

func (a *Authentication) verify(ctx context.Context, verify func(context.Context) (*identity.Principal, error)) (*identity.Principal, error) {
	operation, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	principal, failure := bounded(operation, verify)
	if failure == nil {
		failure = contract.CheckCancellation(operation)
	}
	outcome := "succeeded"
	var code contract.Code
	if failure != nil {
		var typed *contract.Error
		if errors.As(failure, &typed) {
			code = typed.Code
		} else {
			code = contract.Unavailable
		}
		failure = contract.NewError(code, "")
		switch code {
		case contract.Cancelled:
			outcome = "cancelled"
		case contract.InvalidArgument:
			outcome = "invalid"
		case contract.Unauthenticated, contract.Forbidden:
			outcome = "deny"
		default:
			outcome = "unavailable"
		}
	}
	ids := make([]byte, 32)
	if _, err := rand.Read(ids); err != nil {
		return nil, contract.ErrAuditUnavailable
	}
	at := float64(a.writer.now().UnixMilli())
	actor := map[string]any{"kind": "unknown"}
	if principal != nil {
		actor = a.auditActor(principal)
	}
	event := map[string]any{"schemaVersion": float64(1), "eventId": hex.EncodeToString(ids[:16]), "eventType": "heimdall.authentication.completed", "eventVersion": float64(1), "occurredAt": at, "recordedAt": at, "productId": a.writer.product, "environment": a.writer.environment, "tenantId": nil, "actor": actor, "target": map[string]any{"type": "product", "id": a.writer.product}, "action": "authenticate", "outcome": outcome, "requestId": hex.EncodeToString(ids[16:]), "source": "sdk", "sdkVersion": contract.SDKVersion, "policyVersion": a.policy, "attributes": map[string]any{}}
	if task := identity.ExecutionOf(principal); task != nil {
		event["tenantId"] = task.Context.WorkspaceID
	} else if grant, ok := principal.OAuth(); ok {
		event["tenantId"] = grant.WorkspaceID
	}
	if failure != nil {
		event["reasonCode"] = string(code)
	}
	if a.writer.commit(event) != nil {
		return nil, contract.ErrAuditUnavailable
	}
	if failure != nil {
		return nil, failure
	}

	releaseError := contract.CheckCancellation(operation)
	releasedAt := a.writer.now().UnixMilli()
	if releaseError == nil {
		if releasedAt >= principal.ExpiresAt() {
			releaseError = contract.ErrUnauthenticated
		} else if releasedAt < principal.ValidatedAt() || releasedAt-principal.ValidatedAt() >= a.releaseWindow {
			releaseError = contract.ErrUnavailable
		}
	}
	if releaseError != nil {
		var rejected *contract.Error
		_ = errors.As(releaseError, &rejected)
		if _, err := rand.Read(ids[:16]); err != nil {
			return nil, contract.ErrAuditUnavailable
		}
		event["eventId"] = hex.EncodeToString(ids[:16])
		event["recordedAt"] = max(at, float64(a.writer.now().UnixMilli()))
		event["occurredAt"] = event["recordedAt"]
		event["reasonCode"] = string(rejected.Code)
		event["outcome"] = "unavailable"
		if rejected.Code == contract.Cancelled {
			event["outcome"] = "cancelled"
		} else if rejected.Code == contract.Unauthenticated {
			event["outcome"] = "deny"
		}
		if a.writer.commit(event) != nil {
			return nil, contract.ErrAuditUnavailable
		}
		return nil, releaseError
	}
	return principal, nil
}
