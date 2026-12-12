package signin

import (
	"context"
	"slices"
	"strings"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

func evaluateEnrollment[T any](ctx context.Context, deps Dependencies[T], scope PolicyScope,
	access ObservedAccess, policy Policy, invitationRef string, now func() int64) (*Admission, error) {
	e := policy.Enrollment
	if scope.Intent != Enroll && e.Kind != "scim-only" {
		return nil, nil
	}
	if e.Kind == "public" {
		if emailDomain(access.VerifiedEmail) == "" {
			return nil, contract.ErrForbidden
		}
		return &Admission{Kind: e.Kind}, nil
	}
	if scope.WorkspaceID == "" {
		return nil, contract.ErrUnavailable
	}
	key := func(source string) string {
		return "enrollment:" + digest([]byte(strings.Join([]string{
			scope.ProductID, scope.Environment, access.Issuer, access.Subject, scope.WorkspaceID,
			e.Kind, source,
		}, "\x00")))
	}
	plan := &Admission{Kind: e.Kind, WorkspaceID: scope.WorkspaceID, PolicyRevision: policy.Revision}
	switch e.Kind {
	case "invitation-only":
		if invitationRef == "" {
			return nil, contract.ErrForbidden
		}
		if deps.VerifyInvitation == nil {
			return nil, contract.ErrUnavailable
		}
		invite, err := deps.VerifyInvitation(ctx, scope, invitationRef, access.VerifiedIdentity)
		if cancelled := contract.CheckCancellation(ctx); cancelled != nil {
			return nil, cancelled
		}
		if err != nil {
			return nil, err
		}
		if invite == nil || !identifier(invite.InvitationID, 128) || invite.WorkspaceID != scope.WorkspaceID ||
			invite.Recipient != access.VerifiedIdentity || !timestamp(invite.ExpiresAt) ||
			invite.ExpiresAt <= now() || !validRoles(invite.Roles) {
			return nil, contract.ErrForbidden
		}
		for _, role := range invite.Roles {
			if !slices.Contains(e.Roles, role) {
				return nil, contract.ErrForbidden
			}
		}
		plan.ValidUntil = invite.ExpiresAt
		plan.InvitationID = invite.InvitationID
		plan.Roles = slices.Clone(invite.Roles)
		slices.Sort(plan.Roles)
		plan.IdempotencyKey = key(invite.InvitationID)
	case "verified-domain":
		domain := emailDomain(access.VerifiedEmail)
		for _, mapping := range e.Domains {
			if mapping.Domain == domain && mapping.VerifiedUntil > now() {
				plan.ValidUntil = mapping.VerifiedUntil
				plan.Roles, plan.RuleID, plan.IdempotencyKey = []string{mapping.Role}, mapping.RuleID, key(mapping.RuleID)
				return plan, nil
			}
		}
		return nil, contract.ErrForbidden
	case "scim-only":
		if access.OrganizationID != e.OrganizationID {
			return nil, contract.ErrForbidden
		}
		if deps.ReadDirectory == nil {
			return nil, contract.ErrUnavailable
		}
		directory, err := deps.ReadDirectory(ctx, scope, e.OrganizationID, access.Subject)
		if cancelled := contract.CheckCancellation(ctx); cancelled != nil {
			return nil, cancelled
		}
		if err != nil {
			return nil, err
		}
		if directory.Issuer != access.Issuer || directory.OrganizationID != e.OrganizationID ||
			directory.Subject != access.Subject || directory.State != "active" || !humanText(directory.ExternalID, 4096) {
			return nil, contract.ErrForbidden
		}
		if scope.Intent != Enroll {
			return nil, nil
		}
		if !identifier(directory.ActivationID, 128) {
			return nil, contract.ErrForbidden
		}
		plan.ActivationID = directory.ActivationID
		plan.ExternalIDDigest = digest([]byte(directory.ExternalID))
		plan.OrganizationID, plan.RuleID, plan.Roles, plan.IdempotencyKey = e.OrganizationID, e.RuleID, e.Roles, key(strings.Join([]string{e.OrganizationID, e.RuleID, directory.ActivationID, plan.ExternalIDDigest}, "\x00"))
	default:
		return nil, contract.ErrUnavailable
	}
	return plan, nil
}
