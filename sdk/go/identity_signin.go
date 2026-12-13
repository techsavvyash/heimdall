package heimdall

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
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

func enrollmentDeadline(in signin.Completion) int64 {
	end := min(in.FlowExpiresAt, in.Evidence.ExpiresAt)
	if grant := in.Admission; grant != nil && (grant.Kind == "verified-domain" || grant.Kind == "invitation-only") {
		end = min(end, grant.ValidUntil)
	}
	return end
}
func (b *boundIdentity) currentGrant(ctx context.Context, in signin.Completion) (bool, error) {
	if grant := in.Admission; grant != nil && grant.Kind == "scim-only" {
		entry, err := b.readDirectory(ctx, in.Scope, grant.OrganizationID, in.Evidence.Subject)
		if err != nil {
			return false, err
		}
		digest := sha256.Sum256([]byte(entry.ExternalID))
		if entry.State != "active" || entry.OrganizationID != grant.OrganizationID || entry.Issuer != in.Evidence.Issuer || entry.Subject != in.Evidence.Subject || entry.ActivationID != grant.ActivationID || entry.ExternalID == "" || hex.EncodeToString(digest[:]) != grant.ExternalIDDigest {
			return false, nil
		}
	}
	policy, err := b.policy(ctx, in.Scope)
	if err != nil {
		return false, err
	}
	_, stamp, err := signin.NormalizePolicy(policy, in.Scope.WorkspaceID)
	if err != nil {
		return false, err
	}
	return stamp == in.PolicyStamp && time.Now().UnixMilli() < enrollmentDeadline(in), nil
}

func (b *boundIdentity) claim(ctx context.Context, in signin.Completion, recipient Identity) (*Identity, error) {
	if time.Now().UnixMilli() >= enrollmentDeadline(in) {
		return nil, ErrForbidden
	}
	grant := in.Admission
	if grant == nil || grant.Kind == "public" {
		return nil, nil
	}
	if ok, err := b.currentGrant(ctx, in); err != nil || !ok {
		if err != nil {
			return nil, err
		}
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
	if ok, err := b.currentGrant(ctx, in); err != nil {
		return nil, err
	} else if !ok {
		return nil, ErrForbidden
	}
	return sponsor, nil
}

func (b *boundIdentity) failedAdmission(ctx context.Context, in signin.Completion, err error) error {
	grant := in.Admission
	if grant == nil || grant.Kind == "public" {
		return err
	}
	outcome := "unavailable"
	if errors.Is(err, ErrForbidden) || errors.Is(err, ErrUnauthenticated) {
		outcome = "denied"
	}
	audit, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	if failure := b.auditEligibility(audit, signin.EnrollmentAudit{Scope: in.Scope, Identity: signin.VerifiedIdentity{Issuer: in.Evidence.Issuer, Subject: in.Evidence.Subject}, PolicyRevision: grant.PolicyRevision, Policy: grant.Kind, Outcome: outcome}); failure != nil {
		return ErrAuditUnavailable
	}
	return err
}

func (b *boundIdentity) complete(ctx context.Context, in signin.Completion) (result IssuedSession, err error) {
	recipient := Identity{Issuer: in.Evidence.Issuer, Subject: in.Evidence.Subject}
	grant := in.Admission
	if time.Now().UnixMilli() >= enrollmentDeadline(in) ||
		grant != nil && grant.Kind != "public" &&
			(b.options.ClaimEnrollment == nil || in.Scope.WorkspaceID == "" || grant.WorkspaceID != in.Scope.WorkspaceID || b.client.membership == nil) {
		return IssuedSession{}, b.failedAdmission(ctx, in, ErrForbidden)
	}
	// Claim an enrollment source only after the private family passes its cutoff.
	issued, err := b.sessions.Issue(ctx, in.Scope.ClientID, sessionsv06.Issue{
		Flow: in.Flow, ProviderSessionID: in.ProviderSession.SessionID, ProviderVerifiedAt: in.ProviderSession.VerifiedAt, Evidence: in.Evidence, AuthenticatedAt: in.AuthenticatedAt, WorkspaceID: in.Scope.WorkspaceID, EnterpriseEvidence: in.EnterpriseEvidence,
		Tokens: sessionsv06.ProviderTokens{AccessToken: in.AccessToken, RefreshToken: in.RefreshToken},
	})
	if err != nil {
		return IssuedSession{}, b.failedAdmission(ctx, in, err)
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
		return IssuedSession{}, b.failedAdmission(ctx, in, err)
	}
	sponsor, err := b.claim(ctx, in, recipient)
	if err != nil {
		return IssuedSession{}, b.failedAdmission(ctx, in, err)
	}
	if sponsor != nil {
		members := b.client.Tenant(grant.WorkspaceID).Memberships()
		members.validUntil = enrollmentDeadline(in)
		members.eligibility = func(ctx context.Context) (bool, error) { return b.currentGrant(ctx, in) }
		status, err := members.AcceptInvitation(ctx, actor, *sponsor, MembershipRolesInput{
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
