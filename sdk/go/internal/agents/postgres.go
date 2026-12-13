package agents

import (
	"context"
	"database/sql"
	"encoding/json"
	"slices"
	"time"

	"github.com/techsavvyash/heimdall/sdk/go/internal/binding"
	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

type fields map[string]any

type store struct {
	db             *sql.DB
	scope          Scope
	organizationID string
}

func (s *store) apply(ctx context.Context, request fields) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	if err := contract.CheckCancellation(ctx); err != nil {
		return nil, err
	}
	unknown := func() error {
		if err := contract.CheckCancellation(ctx); err != nil {
			return err
		}
		return contract.ErrUnavailable
	}
	tx, err := s.db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelReadCommitted})
	if err != nil {
		return nil, unknown()
	}
	defer tx.Rollback()
	const limits = "SET LOCAL synchronous_commit='on'; SET LOCAL lock_timeout='4s'; SET LOCAL statement_timeout='4s'; SET LOCAL idle_in_transaction_session_timeout='5s'"
	if _, err = tx.ExecContext(ctx, limits); err != nil {
		return nil, unknown()
	}
	request["productId"] = s.scope.ProductID
	request["environment"] = s.scope.Environment
	request["issuer"] = s.scope.Issuer
	request["providerOrganization"] = s.organizationID
	request["version"] = 1
	encoded, err := json.Marshal(request)
	if err != nil {
		return nil, contract.ErrInvalidArgument
	}
	const query = "SELECT heimdall_agents.apply($1::jsonb)"
	var response []byte
	if err = tx.QueryRowContext(ctx, query, string(encoded)).Scan(&response); err != nil {
		return nil, unknown()
	}
	var refusal struct {
		Code contract.Code `json:"code"`
	}
	if json.Unmarshal(response, &refusal) != nil {
		return nil, contract.ErrUnavailable
	}
	op, _ := request["op"].(string)
	operationID, _ := request["operationId"].(string)
	writes := []string{"manage", "begin", "claim", "issue", "claimCleanup", "confirmCleanup"}
	if slices.Contains(writes, op) {
		if err = contract.CheckCancellation(ctx); err != nil {
			return nil, err
		}
		if err = tx.Commit(); err != nil {
			return nil, contract.NewError(contract.OutcomeUnknown, operationID)
		}
	}
	switch refusal.Code {
	case "":
		return response, nil
	case contract.OutcomeUnknown:
		return nil, contract.NewError(refusal.Code, operationID)
	case contract.Unauthenticated, contract.Forbidden, contract.InvalidArgument, contract.NotFound,
		contract.Conflict, contract.Unavailable, contract.DeadlineExceeded, contract.Cancelled, contract.AuditUnavailable:
		return nil, contract.NewError(refusal.Code, "")
	default:
		return nil, contract.ErrUnavailable
	}
}

func load[T any](ctx context.Context, s *store, request fields) (T, error) {
	var result T
	raw, err := s.apply(ctx, request)
	if err != nil {
		return result, err
	}
	if json.Unmarshal(raw, &result) != nil {
		return result, contract.ErrUnavailable
	}
	return result, nil
}

type assignment struct {
	WorkloadInvocation
	senderDigest, executionDigest string
}

func (a assignment) fields(op string) fields {
	result := fields{
		"op": op, "clientId": a.ClientID, "audience": a.Audience, "workloadId": a.WorkloadID,
		"executionId": a.ExecutionID, "credentialId": a.CredentialID, "executionDigest": a.executionDigest,
		"executionUntil": a.ExpiresAt,
	}
	if a.SpiffeID != "" {
		result["spiffeId"] = a.SpiffeID
	}
	return result
}

func (s *store) bindings(a assignment, op string, observe func([]byte) error) (*binding.Store, binding.Scope, *binding.ExecutionBinding) {
	config := binding.Scope{
		ProductID: s.scope.ProductID, Environment: s.scope.Environment, Issuer: s.scope.Issuer,
		ClientID: a.ClientID, Audience: a.Audience,
	}
	wrapper := binding.WithProjectionApplier(func(ctx context.Context, raw []byte) ([]byte, error) {
		request := a.fields(op)
		request["binding"] = json.RawMessage(raw)
		response, err := s.apply(ctx, request)
		if err == nil && observe != nil {
			err = observe(response)
		}
		return response, err
	})
	return wrapper, config, &binding.ExecutionBinding{CredentialID: a.CredentialID, ExecutionID: a.ExecutionID}
}

type registeredMachine struct {
	ProviderSubject string `json:"providerSubject"`
	KeyID           string `json:"keyId"`
}

func (m registeredMachine) valid() bool {
	return providerSubject(m.ProviderSubject) && identifier(m.KeyID)
}

func requireReceipt(row Receipt) (Receipt, error) {
	if !identifier(row.OperationID) || !logicalSubject(row.AgentSubject) ||
		row.Revision <= 0 || row.Revision > maxSafe ||
		(row.CredentialID != "" && !identifier(row.CredentialID)) ||
		!slices.Contains([]string{"", "pending", "unknown", "confirmed"}, row.ProviderCleanup) ||
		!slices.Contains([]Operation{RegisterOperation, AddCredentialOperation, RotateCredentialOperation,
			RevokeCredentialOperation, DisableOperation}, row.Action) {
		return Receipt{}, contract.ErrUnavailable
	}
	return row, nil
}
