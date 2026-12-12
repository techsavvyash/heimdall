package heimdall

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"slices"
	"time"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
	"github.com/techsavvyash/heimdall/sdk/go/internal/sessionsv06"
	"github.com/techsavvyash/heimdall/sdk/go/internal/signin"
)

type SignInBegin = signin.BeginInput
type SignInAdvance = signin.AdvanceInput
type SignInProgress = signin.Progress
type SignInResult = signin.Result[IssuedSession]

type SignIn struct{ b *boundIdentity }

func (c *Client) SignIn() *SignIn {
	if c == nil || c.bound == nil {
		return nil
	}
	return &SignIn{b: c.bound}
}

func (s *SignIn) Begin(ctx context.Context, input SignInBegin) (SignInProgress, error) {
	if s == nil || s.b == nil || ctx == nil {
		return SignInProgress{}, ErrInvalidArgument
	}
	if err := s.b.storage.Ready(ctx); err != nil {
		return SignInProgress{}, err
	}
	return s.b.flow.Begin(ctx, input)
}

func (s *SignIn) Advance(ctx context.Context, input SignInAdvance) (SignInResult, error) {
	if s == nil || s.b == nil || ctx == nil {
		return SignInResult{}, ErrInvalidArgument
	}
	if err := s.b.storage.Ready(ctx); err != nil {
		return SignInResult{}, err
	}
	return s.b.flow.Advance(ctx, input)
}

func (b *boundIdentity) claim(ctx context.Context, in signin.Completion, recipient Identity) (*Identity, error) {
	grant := in.Admission
	if grant == nil || grant.Kind == "public" {
		return nil, nil
	}
	if b.options.ClaimEnrollment == nil || in.Scope.WorkspaceID == "" || grant.WorkspaceID != in.Scope.WorkspaceID || b.client.membership == nil {
		return nil, ErrForbidden
	}
	claim := EnrollmentClaim{Scope: in.Scope, Recipient: recipient, Admission: *grant}
	claim.Admission.Roles = slices.Clone(grant.Roles)
	signer, err := callIdentityPort(ctx, func(ctx context.Context) (*Identity, error) { return b.options.ClaimEnrollment(ctx, claim) })
	if err != nil {
		return nil, err
	}
	sponsor := snapshotOption(signer)
	if sponsor == nil || sponsor.Issuer != recipient.Issuer || sponsor.Subject == recipient.Subject {
		return nil, ErrForbidden
	}
	if _, err := contract.EncodeIdentity(sponsor.Issuer, sponsor.Subject); err != nil {
		return nil, err
	}
	policy, err := b.policy(ctx, in.Scope)
	if err != nil {
		return nil, err
	}
	_, stamp, err := signin.NormalizePolicy(policy, in.Scope.WorkspaceID)
	if err != nil {
		return nil, err
	}
	if stamp != in.PolicyStamp || policy.Revision != grant.PolicyRevision || policy.Enrollment.Kind != grant.Kind {
		return nil, ErrForbidden
	}
	return sponsor, nil
}

func (b *boundIdentity) complete(ctx context.Context, in signin.Completion) (result IssuedSession, err error) {
	recipient := Identity{Issuer: in.Evidence.Issuer, Subject: in.Evidence.Subject}
	sponsor, err := b.claim(ctx, in, recipient)
	if err != nil {
		return IssuedSession{}, err
	}
	issued, err := b.sessions.Issue(ctx, in.Scope.ClientID, sessionsv06.Issue{
		Flow: in.Flow, Evidence: in.Evidence, AuthenticatedAt: in.AuthenticatedAt, WorkspaceID: in.Scope.WorkspaceID, EnterpriseEvidence: in.EnterpriseEvidence,
		Tokens: sessionsv06.ProviderTokens{AccessToken: in.AccessToken, RefreshToken: in.RefreshToken},
	})
	if err != nil {
		return IssuedSession{}, err
	}
	// Failed admission never releases a handle. Revoke even when the request was cancelled.
	defer func() {
		if err != nil {
			var nonce [16]byte
			rand.Read(nonce[:])
			cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
			defer cancel()
			_, revokeErr := b.sessions.Revoke(cleanup, sessionsv06.Actor{Principal: issued.Principal}, issued.FamilyID, hex.EncodeToString(nonce[:]))
			if revokeErr != nil && !errors.Is(err, ErrOutcomeUnknown) {
				err = revokeErr
			}
		}
	}()
	credential := SessionCredential{ClientID: in.Scope.ClientID, Handle: issued.Handle}
	actor, err := b.client.Authenticate(ctx, credential)
	if err != nil {
		return IssuedSession{}, err
	}
	if sponsor != nil {
		grant := in.Admission
		status, err := b.client.Tenant(grant.WorkspaceID).Memberships().AcceptInvitation(ctx, actor, *sponsor, MembershipRolesInput{
			MembershipInput: MembershipInput{Target: recipient, IdempotencyKey: grant.IdempotencyKey}, Roles: slices.Clone(grant.Roles),
		})
		if err != nil {
			return IssuedSession{}, err
		}
		if status.Status != "confirmed" {
			return IssuedSession{}, contract.NewError("outcome_unknown", status.OperationID)
		}
	}
	if err := contract.CheckCancellation(ctx); err != nil {
		return IssuedSession{}, err
	}
	return IssuedSession{SessionCredential: credential, SessionID: issued.FamilyID, ExpiresAt: issued.ExpiresAt}, nil
}
