package postgres

import (
	"context"
	"database/sql"
)

const v06FoundationChecksum = "ef6d6f07c2541055a12cfe9231133a4d549035a776ef06dc5802878e17c55904"

// CheckV06Readiness verifies the staged contract gate. Future runtime admission
// must also enforce the feature-specific readiness and cutover proofs.
func CheckV06Readiness(ctx context.Context, db *sql.DB) error {
	return checkReadiness(ctx, db, "SELECT heimdall_v06.ready($1, 6, 6) AS ready", v06FoundationChecksum)
}
