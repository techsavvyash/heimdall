package heimdall

import (
	"context"
	"time"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
	"github.com/techsavvyash/heimdall/sdk/go/internal/signin"
)

func (b *boundIdentity) policy(ctx context.Context, scope SignInScope) (SignInPolicy, error) {
	raw, err := callIdentityPort(ctx, func(ctx context.Context) (SignInPolicy, error) { return b.options.Policy(ctx, scope) })
	if err != nil {
		return SignInPolicy{}, err
	}
	policy, _, err := signin.NormalizePolicy(raw, scope.WorkspaceID)
	if err != nil {
		return SignInPolicy{}, err
	}
	if b.tenantSSO != nil && scope.WorkspaceID != "" {
		required, err := callIdentityPort(ctx, func(ctx context.Context) (*TenantSSOPolicy, error) { return b.tenantSSO(ctx, scope.WorkspaceID) })
		if err != nil {
			return SignInPolicy{}, err
		}
		if required != nil {
			rule := SignInSSO(*required)
			if current := policy.SSO; current != nil {
				if current.OrganizationID != rule.OrganizationID || current.ProviderID != rule.ProviderID || current.Protocol != rule.Protocol || current.PolicyVersion != rule.PolicyVersion {
					return SignInPolicy{}, ErrUnavailable
				}
				rule.MaxAgeMS = min(current.MaxAgeMS, rule.MaxAgeMS)
			}
			policy.SSO = &rule
			policy, _, err = signin.NormalizePolicy(policy, scope.WorkspaceID)
			if err != nil {
				return SignInPolicy{}, err
			}
		}
	}
	valid := func(role string) bool { _, ok := b.manifest.Roles[role]; return ok && role != b.manifest.OwnerRole }
	for _, role := range policy.Enrollment.Roles {
		if !valid(role) {
			return SignInPolicy{}, ErrUnavailable
		}
	}
	for _, domain := range policy.Enrollment.Domains {
		if !valid(domain.Role) {
			return SignInPolicy{}, ErrUnavailable
		}
	}
	return policy, nil
}

func (b *boundIdentity) readDirectory(ctx context.Context, s SignInScope, org, sub string) (DirectoryObservation, error) {
	if b.options.ReadDirectory == nil {
		return DirectoryObservation{}, ErrUnavailable
	}
	return callIdentityPort(ctx, func(ctx context.Context) (DirectoryObservation, error) {
		return b.options.ReadDirectory(ctx, s, org, sub)
	})
}

func (b *boundIdentity) checkWorkspace(ctx context.Context, workspaceID, clientID, subject string, enterprise *contract.EnterpriseEvidence) error {
	cfg := b.cfg
	scope := SignInScope{Scope: SessionScope{ProductID: cfg.ProductID, Environment: cfg.Environment, Issuer: cfg.Issuer, Audience: cfg.Audience, ClientID: clientID}, WorkspaceID: workspaceID, Intent: signin.SignIn}
	policy, err := b.policy(ctx, scope)
	if err != nil {
		return err
	}
	if p := policy.SSO; p != nil {
		target := contract.EnterpriseScope{ProductID: cfg.ProductID, Environment: cfg.Environment, ClientID: clientID, Issuer: cfg.Issuer, Subject: subject, TenantID: workspaceID, OrganizationID: p.OrganizationID, PolicyVersion: p.PolicyVersion, ProviderID: p.ProviderID, Protocol: p.Protocol}
		if err := contract.ValidateEnterpriseEvidence(enterprise, target, time.Now().UnixMilli(), p.MaxAgeMS); err != nil {
			return err
		}
	}
	if policy.Enrollment.Kind != "scim-only" {
		return nil
	}
	org := policy.Enrollment.OrganizationID
	status, err := b.readDirectory(ctx, scope, org, subject)
	if err != nil {
		return err
	}
	if status.State != "active" || status.OrganizationID != org || status.Issuer != cfg.Issuer || status.Subject != subject || status.ExternalID == "" {
		return ErrUnauthenticated
	}
	return nil
}

func (b *boundIdentity) auditEligibility(ctx context.Context, event signin.EnrollmentAudit) error {
	return b.client.authentication.Enrollment(ctx, Identity(event.Identity), event.Scope.WorkspaceID, event.Policy, event.PolicyRevision, b.cfg.OpenFGA.ModelID, b.cfg.ManifestVersion, event.Outcome)
}
