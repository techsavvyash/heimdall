package execution

import (
	"context"
	"slices"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
	"github.com/techsavvyash/heimdall/sdk/go/internal/delegation"
)

// CheckTaskContext compares every immutable field attributed to the held principal.
func CheckTaskContext(ctx context.Context, audited, current delegation.ExecutionContext) error {
	if err := contract.CheckCancellation(ctx); err != nil {
		return err
	}
	sameInitiator := audited.Initiator == nil && current.Initiator == nil ||
		audited.Initiator != nil && current.Initiator != nil && *audited.Initiator == *current.Initiator
	if audited.ExecutionID != current.ExecutionID || audited.Mode != current.Mode ||
		audited.Actor != current.Actor || audited.Authority != current.Authority ||
		!sameInitiator || audited.InstructionID != current.InstructionID ||
		audited.ClientID != current.ClientID || audited.Audience != current.Audience ||
		audited.ExpiresAt != current.ExpiresAt || !slices.Equal(audited.GrantLineage, current.GrantLineage) {
		return contract.ErrForbidden
	}
	return nil
}
