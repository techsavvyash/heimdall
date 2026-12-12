package binding

import (
	"context"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

func (s *Store) Bind(ctx context.Context, scope Scope, input BindCredential) (Receipt, error) {
	if err := validScope(ctx, scope); err != nil {
		return Receipt{}, err
	}
	request, err := bindProjection(scope, input)
	if err != nil {
		return Receipt{}, err
	}
	request.Op = "bind"
	return s.applyReceipt(ctx, request)
}

func (s *Store) Rotate(ctx context.Context, scope Scope, input RotateCredential) (Receipt, error) {
	if err := validScope(ctx, scope); err != nil {
		return Receipt{}, err
	}
	if !idPattern.MatchString(input.PreviousID) || input.PreviousID == input.CredentialID {
		return Receipt{}, contract.ErrInvalidArgument
	}
	request, err := bindProjection(scope, input.BindCredential)
	if err != nil {
		return Receipt{}, err
	}
	request.Op = "rotate"
	request.PreviousID = input.PreviousID
	return s.applyReceipt(ctx, request)
}

func bindProjection(scope Scope, input BindCredential) (projection, error) {
	registration := input.Registration
	if !validManagement(input.Management) || !idPattern.MatchString(input.AgentID) ||
		!idPattern.MatchString(input.CredentialID) || registration.Kind != MachineEvidence ||
		len(registration.KeyIDs) != 1 || !idPattern.MatchString(registration.KeyIDs[0]) {
		return projection{}, contract.ErrInvalidArgument
	}
	if !validIssuer(registration.Issuer) {
		return projection{}, contract.ErrInvalidArgument
	}
	encoded, err := principal(registration.Issuer, registration.Subject)
	if err != nil {
		return projection{}, err
	}
	if registration.Issuer != scope.Issuer {
		return projection{}, contract.ErrUnauthenticated
	}
	return projection{
		Scope: scope, Actor: input.Actor, OperationID: input.OperationID, AgentID: input.AgentID,
		CredentialID: input.CredentialID, Machine: digest([]byte(encoded)), KeyID: registration.KeyIDs[0],
	}, nil
}

func (s *Store) Revoke(ctx context.Context, scope Scope, input RevokeBinding) (Receipt, error) {
	if err := validScope(ctx, scope); err != nil {
		return Receipt{}, err
	}
	if !validManagement(input.Management) {
		return Receipt{}, contract.ErrInvalidArgument
	}
	target, err := revokeTarget(scope, input.TargetType, input.TargetID)
	if err != nil {
		return Receipt{}, err
	}
	return s.applyReceipt(ctx, projection{
		Scope: scope, Op: "revoke", Actor: input.Actor, OperationID: input.OperationID,
		TargetType: input.TargetType, TargetID: target,
	})
}

func revokeTarget(scope Scope, kind Target, target string) (string, error) {
	switch kind {
	case TargetHuman:
		return principal(scope.Issuer, target)
	case TargetProduct:
		if target == "*" {
			return target, nil
		}
	case TargetClient:
		if contract.ValidClientID(target) {
			return target, nil
		}
	case TargetFamily, TargetExecution, TargetCredential, TargetAgent:
		if idPattern.MatchString(target) {
			return target, nil
		}
	}
	return "", contract.ErrInvalidArgument
}
