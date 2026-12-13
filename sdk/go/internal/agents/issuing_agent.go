package agents

import (
	"context"
	"errors"
	"slices"
	"time"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

type issuingAgentBinding struct {
	registeredMachine
	Active          *bool  `json:"active"`
	FamilyID        string `json:"familyId"`
	ExecutionDigest string `json:"executionDigest"`
	Revision        int64  `json:"revision"`
}

func (s *store) issuingAgent(ctx context.Context, subject, clientID, audience, executionID string) (*issuingAgentBinding, error) {
	row, err := load[issuingAgentBinding](ctx, s, fields{
		"op": "issuingAgent", "agentSubject": subject, "clientId": clientID,
		"audience": audience, "executionId": executionID,
	})
	if errors.Is(err, contract.ErrInvalidArgument) {
		// This operation's inputs were validated. An older storage function
		// cannot provide the current issuing authority check.
		return nil, contract.ErrUnavailable
	}
	if err != nil {
		return nil, err
	}
	if row.Active == nil {
		return nil, contract.ErrUnavailable
	}
	if !*row.Active {
		return nil, nil
	}
	if !row.registeredMachine.valid() || !identifier(row.FamilyID) || !sha256Format.MatchString(row.ExecutionDigest) ||
		row.Revision <= 0 || row.Revision > maxSafe {
		return nil, contract.ErrUnavailable
	}
	return &row, nil
}

func (r *Runtime) IssuingAgent(ctx context.Context, subject, clientID, executionID string) (bool, error) {
	if !logicalSubject(subject) || !contract.ValidClientID(clientID) || !identifier(executionID) {
		return false, contract.ErrInvalidArgument
	}
	if !slices.Contains(r.options.Clients, clientID) {
		return false, nil
	}
	lookup := func(ctx context.Context) (*issuingAgentBinding, error) {
		return r.store.issuingAgent(ctx, subject, clientID, r.options.Zitadel.Audience, executionID)
	}
	return confirmIssuingAgent(ctx, lookup, r.provider.checkRegistration)
}

func confirmIssuingAgent(ctx context.Context, lookup func(context.Context) (*issuingAgentBinding, error),
	checkRegistration func(context.Context, string, string) (int64, error)) (bool, error) {
	if err := contract.CheckCancellation(ctx); err != nil {
		return false, err
	}
	observed, err := lookup(ctx)
	if err != nil || observed == nil {
		return false, err
	}
	keyExpiry, err := checkRegistration(ctx, observed.ProviderSubject, observed.KeyID)
	if cancelled := contract.CheckCancellation(ctx); cancelled != nil {
		return false, cancelled
	}
	if errors.Is(err, contract.ErrUnauthenticated) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	fresh, err := lookup(ctx)
	if err != nil || fresh == nil {
		return false, err
	}
	if err := contract.CheckCancellation(ctx); err != nil {
		return false, err
	}
	return fresh.FamilyID == observed.FamilyID && fresh.Revision == observed.Revision &&
		fresh.registeredMachine == observed.registeredMachine && fresh.ExecutionDigest == observed.ExecutionDigest &&
		(keyExpiry == 0 || keyExpiry > time.Now().UnixMilli()), nil
}
