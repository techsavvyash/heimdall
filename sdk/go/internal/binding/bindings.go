package binding

import (
	"context"
	"crypto/subtle"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

func (s *Store) Begin(ctx context.Context, scope Scope, execution *ExecutionBinding) (Flow, error) {
	if err := validScope(ctx, scope); err != nil {
		return Flow{}, err
	}
	request := projection{Scope: scope, Op: "begin"}
	if execution != nil {
		if !validExecution(execution.CredentialID, execution.ExecutionID) {
			return Flow{}, contract.ErrInvalidArgument
		}
		request.CredentialID = execution.CredentialID
		request.ExecutionID = execution.ExecutionID
	}
	secret, hash := newSecret()
	request.Flow = hash
	if err := s.apply(ctx, request, &empty{}); err != nil {
		return Flow{}, err
	}
	return Flow{Flow: secret}, nil
}

func (s *Store) IssueHuman(ctx context.Context, scope Scope, input HumanIssue) (IssuedFamily, error) {
	if err := validScope(ctx, scope); err != nil {
		return IssuedFamily{}, err
	}
	request, err := issueProjection(scope, input.Flow, input.Evidence, input.ExpiresAt)
	if err != nil {
		return IssuedFamily{}, err
	}
	request.Principal, err = evidencePrincipal(scope, input.Evidence, HumanEvidence, AuthorizationCode)
	if err != nil {
		return IssuedFamily{}, err
	}
	request.Kind = HumanFamily
	if input.RefreshDigest != nil {
		if !digestPattern.MatchString(*input.RefreshDigest) {
			return IssuedFamily{}, contract.ErrUnauthenticated
		}
		request.RefreshDigest = *input.RefreshDigest
	}
	return s.issue(ctx, request)
}

func (s *Store) IssueMachine(ctx context.Context, scope Scope, input MachineIssue) (IssuedFamily, error) {
	if err := validScope(ctx, scope); err != nil {
		return IssuedFamily{}, err
	}
	request, err := issueProjection(scope, input.Flow, input.Evidence, input.ExpiresAt)
	if err != nil {
		return IssuedFamily{}, err
	}
	subject, err := evidencePrincipal(scope, input.Evidence, MachineEvidence, MachineAssertion)
	if err != nil {
		return IssuedFamily{}, err
	}
	if !validExecution(input.CredentialID, input.ExecutionID) || !idPattern.MatchString(input.Evidence.KeyID) {
		return IssuedFamily{}, contract.ErrUnauthenticated
	}
	request.Kind = AgentFamily
	request.KeyID = input.Evidence.KeyID
	request.Machine = digest([]byte(subject))
	request.CredentialID = input.CredentialID
	request.ExecutionID = input.ExecutionID
	return s.issue(ctx, request)
}

func issueProjection(scope Scope, flow string, evidence Evidence, expiresAt int64) (projection, error) {
	flowHash, err := SecretDigest(flow)
	if err != nil {
		return projection{}, err
	}
	if subtle.ConstantTimeCompare([]byte(evidence.FlowDigest), []byte(flowHash)) != 1 {
		return projection{}, contract.ErrUnauthenticated
	}
	if !validMillis(expiresAt) {
		return projection{}, contract.ErrInvalidArgument
	}
	return projection{
		Scope: scope, Op: "issue", Flow: flowHash, FlowDigest: evidence.FlowDigest, AccessUntil: evidence.ExpiresAt,
		ExpiresAt: expiresAt, Proof: evidence.ProofID,
	}, nil
}

func (s *Store) issue(ctx context.Context, request projection) (IssuedFamily, error) {
	secret, hash := newSecret()
	request.Handle = hash
	request.FamilyID = newFamilyID()
	family, err := s.applyFamily(ctx, request)
	if err != nil {
		return IssuedFamily{}, err
	}
	return IssuedFamily{Family: family, Handle: secret}, nil
}

func (s *Store) Verify(ctx context.Context, scope Scope, handle string, execution *ExecutionBinding) (Family, error) {
	if err := validScope(ctx, scope); err != nil {
		return Family{}, err
	}
	hash, err := SecretDigest(handle)
	if err != nil {
		return Family{}, err
	}
	request := projection{Scope: scope, Op: "verify", Handle: hash}
	if execution != nil {
		if !validExecution(execution.CredentialID, execution.ExecutionID) {
			return Family{}, contract.ErrUnauthenticated
		}
		request.CredentialID = execution.CredentialID
		request.ExecutionID = execution.ExecutionID
	}
	return s.applyFamily(ctx, request)
}

func (s *Store) Reserve(ctx context.Context, scope Scope, handle string) (ReservedRefresh, error) {
	if err := validScope(ctx, scope); err != nil {
		return ReservedRefresh{}, err
	}
	handleHash, err := SecretDigest(handle)
	if err != nil {
		return ReservedRefresh{}, err
	}
	attempt, attemptHash := newSecret()
	family, err := s.applyFamily(ctx, projection{
		Scope: scope, Op: "reserve", Handle: handleHash, Attempt: attemptHash,
	})
	if err != nil {
		return ReservedRefresh{}, err
	}
	return ReservedRefresh{Family: family, Attempt: attempt}, nil
}

func (s *Store) Finish(ctx context.Context, scope Scope, input FinishRefresh) (Family, error) {
	if err := validScope(ctx, scope); err != nil {
		return Family{}, err
	}
	handle, err := SecretDigest(input.Handle)
	if err != nil {
		return Family{}, err
	}
	attempt, err := SecretDigest(input.Attempt)
	if err != nil {
		return Family{}, err
	}
	principal, err := evidencePrincipal(scope, input.Evidence, HumanEvidence, RefreshExchange)
	if err != nil {
		return Family{}, err
	}
	if !digestPattern.MatchString(input.RefreshDigest) {
		return Family{}, contract.ErrUnauthenticated
	}
	return s.applyFamily(ctx, projection{
		Scope: scope, Op: "finish", Handle: handle, Attempt: attempt, Principal: principal,
		Proof: input.Evidence.ProofID, AccessUntil: input.Evidence.ExpiresAt, RefreshDigest: input.RefreshDigest,
	})
}
