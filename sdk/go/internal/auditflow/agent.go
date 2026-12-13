package auditflow

import (
	"context"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
	"github.com/techsavvyash/heimdall/sdk/go/internal/identity"
)

// CheckAgentPermission records the normal permission decision with the
// exact hashed management target for the product-scoped operation.
func (a *Authentication) CheckAgentPermission(
	ctx context.Context, actor *identity.Principal, action, model string, version int, targetDigest string,
	evaluate func(context.Context, string) (bool, error),
) (bool, error) {
	target := map[string]any{"type": "agent_operation", "id": targetDigest}
	return a.checkTargetPermission(ctx, actor, "", action, model, version, "", target, false, evaluate)
}

// CommitAgentAudit uses the same semantic validation and durable receipt as
// every decision. The caller constructs the event in the trusted SDK.
func (a *Authentication) CommitAgentAudit(event map[string]any) error {
	if a == nil || a.writer == nil || event["productId"] != a.writer.product ||
		event["environment"] != a.writer.environment {
		return contract.ErrAuditUnavailable
	}
	return a.writer.commit(event)
}
