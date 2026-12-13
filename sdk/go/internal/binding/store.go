package binding

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"strings"
	"time"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

// ProjectionApplier lets an internal store compose binding transitions with its
// own writes. It receives the validated binding projection, never raw tokens.
type ProjectionApplier func(context.Context, []byte) ([]byte, error)

type Store struct {
	db              *sql.DB
	applyProjection ProjectionApplier
}

func WithProjectionApplier(apply ProjectionApplier) *Store {
	return &Store{applyProjection: apply}
}

func NewStore(db *sql.DB) (*Store, error) {
	if db == nil {
		return nil, contract.ErrInvalidArgument
	}
	return &Store{db: db}, nil
}

type projection struct {
	Scope
	Version       int        `json:"version"`
	Op            string     `json:"op"`
	Flow          string     `json:"flow,omitempty"`
	FlowDigest    string     `json:"flowDigest,omitempty"`
	Handle        string     `json:"handle,omitempty"`
	Attempt       string     `json:"attempt,omitempty"`
	FamilyID      string     `json:"familyId,omitempty"`
	Kind          FamilyKind `json:"kind,omitempty"`
	Principal     string     `json:"principal,omitempty"`
	Machine       string     `json:"machine,omitempty"`
	AccessUntil   int64      `json:"accessUntil,omitempty"`
	ExpiresAt     int64      `json:"expiresAt,omitempty"`
	Proof         string     `json:"proof,omitempty"`
	RefreshDigest string     `json:"refreshDigest,omitempty"`
	CredentialID  string     `json:"credentialId,omitempty"`
	ExecutionID   string     `json:"executionId,omitempty"`
	Actor         string     `json:"actor,omitempty"`
	OperationID   string     `json:"operationId,omitempty"`
	AgentID       string     `json:"agentId,omitempty"`
	KeyID         string     `json:"keyId,omitempty"`
	PreviousID    string     `json:"previousId,omitempty"`
	TargetType    Target     `json:"targetType,omitempty"`
	TargetID      string     `json:"targetId,omitempty"`
}

type response interface {
	valid() bool
}

type empty struct{}

func (*empty) valid() bool { return true }

func (family *Family) valid() bool {
	if !familyPattern.MatchString(family.FamilyID) ||
		!validMillis(family.Revision) || !validMillis(family.IssuedAt) ||
		!validMillis(family.ExpiresAt) || family.ExpiresAt <= family.IssuedAt {
		return false
	}
	switch family.Kind {
	case HumanFamily:
		_, err := contract.DecodeIdentity(family.Principal)
		return err == nil && family.CredentialID == "" && family.ExecutionID == ""
	case AgentFamily:
		return idPattern.MatchString(family.Principal) && validExecution(family.CredentialID, family.ExecutionID)
	default:
		return false
	}
}

type receiptResponse struct {
	Revision *int64 `json:"revision"`
	Replayed *bool  `json:"replayed"`
}

func (receipt *receiptResponse) valid() bool {
	return receipt.Revision != nil && *receipt.Revision >= 0 && *receipt.Revision <= maxSafe &&
		receipt.Replayed != nil
}

func sqlRefusal(code contract.Code, operationID string) error {
	switch code {
	case contract.Unauthenticated, contract.Forbidden, contract.InvalidArgument, contract.NotFound,
		contract.Conflict, contract.Unavailable, contract.DeadlineExceeded, contract.Cancelled,
		contract.AuditUnavailable:
		return contract.NewError(code, "")
	case contract.OutcomeUnknown:
		return contract.NewError(code, operationID)
	default:
		return contract.ErrUnavailable
	}
}

func storageError(ctx context.Context) error {
	if err := contract.CheckCancellation(ctx); err != nil {
		return err
	}
	return contract.ErrUnavailable
}

func (s *Store) apply(ctx context.Context, request projection, result response) error {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	if err := contract.CheckCancellation(ctx); err != nil {
		return err
	}

	request.Version = 1
	payload, err := json.Marshal(request)
	if err != nil {
		return contract.ErrInvalidArgument
	}
	if s.applyProjection != nil {
		encoded, err := s.applyProjection(ctx, payload)
		if err != nil {
			return err
		}
		refusal, invalid := decodeResponse(encoded, request, result)
		if invalid != nil {
			return invalid
		}
		return refusal
	}
	tx, err := s.db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelReadCommitted})
	if err != nil {
		return storageError(ctx)
	}
	defer tx.Rollback()
	const timeoutSettings = "SET LOCAL synchronous_commit = 'on'; " +
		"SET LOCAL lock_timeout = '4s'; SET LOCAL statement_timeout = '4s'; " +
		"SET LOCAL idle_in_transaction_session_timeout = '5s'"
	if _, err = tx.ExecContext(ctx, timeoutSettings); err != nil {
		return storageError(ctx)
	}
	if err := contract.CheckCancellation(ctx); err != nil {
		return err
	}

	var encoded []byte
	const apply = "SELECT heimdall_bindings.apply($1::jsonb)"
	if err = tx.QueryRowContext(ctx, apply, string(payload)).Scan(&encoded); err != nil {
		return storageError(ctx)
	}
	refusal, invalid := decodeResponse(encoded, request, result)
	if invalid != nil {
		return invalid
	}
	if err := contract.CheckCancellation(ctx); err != nil {
		return err
	}
	// The SQL may consume a one-time flow even when it returns a refusal.
	// Commit the decision before returning it to the adapter.
	if err := tx.Commit(); err != nil {
		if request.Op == "verify" {
			return storageError(ctx)
		}
		return contract.NewError(contract.OutcomeUnknown, request.OperationID)
	}
	return refusal
}

func decodeResponse(encoded []byte, request projection, result response) (refusal, invalid error) {
	var metadata struct {
		Code json.RawMessage `json:"code"`
	}
	if !bytes.HasPrefix(bytes.TrimSpace(encoded), []byte("{")) || json.Unmarshal(encoded, &metadata) != nil {
		return nil, contract.ErrUnavailable
	}
	if metadata.Code != nil {
		var code contract.Code
		if json.Unmarshal(metadata.Code, &code) != nil || code == "" {
			return nil, contract.ErrUnavailable
		}
		refusal = sqlRefusal(code, request.OperationID)
	} else if json.Unmarshal(encoded, result) != nil || !result.valid() {
		return nil, contract.ErrUnavailable
	}

	if family, ok := result.(*Family); ok && refusal == nil && family.Kind == HumanFamily {
		id, err := contract.DecodeIdentity(family.Principal)
		if err != nil || id.Issuer != request.Issuer || strings.ContainsRune(id.Subject, 0) {
			return nil, contract.ErrUnavailable
		}
	}
	return refusal, nil
}

func (s *Store) applyFamily(ctx context.Context, request projection) (Family, error) {
	var family Family
	if err := s.apply(ctx, request, &family); err != nil {
		return Family{}, err
	}
	return family, nil
}

func (s *Store) applyReceipt(ctx context.Context, request projection) (Receipt, error) {
	var receipt receiptResponse
	if err := s.apply(ctx, request, &receipt); err != nil {
		return Receipt{}, err
	}
	return Receipt{Revision: *receipt.Revision, Replayed: *receipt.Replayed}, nil
}
