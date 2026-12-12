package postgres

import (
	"context"
	"database/sql"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

// BoundSessionStore keeps the token database and its key ring together.
type BoundSessionStore struct {
	DB     *sql.DB
	Cipher *contract.RecordCipher
}

func (s *BoundSessionStore) Ready(ctx context.Context) error {
	if s == nil || s.Cipher == nil {
		return contract.ErrInvalidArgument
	}
	return checkReadiness(ctx, s.DB, `SELECT storage.ready
 AND has_function_privilege('heimdall_bindings.apply(jsonb)','EXECUTE')
 AND has_function_privilege('heimdall_bindings.apply_session(jsonb)','EXECUTE')
 AND has_function_privilege('heimdall_sign_in.apply(jsonb)','EXECUTE')
 FROM (`+boundRetentionReadinessSQL+`) storage`, retentionReadinessArgs()...)
}
