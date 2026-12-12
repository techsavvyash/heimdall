package signin

import (
	"context"
	"errors"
	"slices"
	"strings"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

func (p *ZitadelProvider) Register(ctx context.Context, input RegistrationInput) (string, error) {
	registration := p.config.Registration
	if registration == nil {
		return "", contract.ErrUnavailable
	}
	settings, err := p.allowPassword(ctx, registration.OrganizationID)
	if err != nil {
		return "", err
	}
	if !settings.AllowRegister {
		return "", contract.ErrUnauthenticated
	}
	var created struct{ ID string }
	err = p.api(ctx, "/v2/users/new", "", map[string]any{
		"organizationId": registration.OrganizationID, "username": input.Email,
		"human": map[string]any{
			"profile": map[string]string{"givenName": input.GivenName, "familyName": input.FamilyName},
			"email": map[string]any{"email": input.Email, "sendCode": map[string]string{
				"urlTemplate": registration.VerificationURL + "?code={{.Code}}",
			}},
			"password": map[string]any{"password": input.Password, "changeRequired": false},
		},
	}, &created)
	if errors.Is(err, contract.ErrUnauthenticated) {
		// Existing and newly created users receive the same next challenge.
		return "", nil
	}
	if err != nil {
		return "", err
	}
	if !identifier(created.ID, 128) {
		return "", contract.ErrUnavailable
	}
	return created.ID, nil
}

func (p *ZitadelProvider) VerifyEmail(ctx context.Context, subject, code string) error {
	registration := p.config.Registration
	if registration == nil || !identifier(subject, 128) {
		return contract.ErrUnauthenticated
	}
	settings, err := p.allowPassword(ctx, registration.OrganizationID)
	if err != nil {
		return err
	}
	if !settings.AllowRegister {
		return contract.ErrUnauthenticated
	}
	return p.api(ctx, "/v2/users/"+subject+"/email/verify", "", map[string]string{"verificationCode": code}, &map[string]any{})
}

func (p *ZitadelProvider) findRecoveryUser(ctx context.Context, identifierValue, organizationID string) (string, error) {
	const equals = "TEXT_QUERY_METHOD_EQUALS_IGNORE_CASE"
	login := map[string]any{"loginNameQuery": map[string]string{"loginName": identifierValue, "method": equals}}
	var candidate map[string]any
	if emailDomain(identifierValue) != "" {
		candidate = map[string]any{"orQuery": map[string]any{"queries": []any{
			map[string]any{"emailQuery": map[string]string{"emailAddress": identifierValue, "method": equals}}, login,
		}}}
	} else {
		candidate = login
	}
	var found struct{ Result []zitadelUser }
	err := p.api(ctx, "/v2/users", "", map[string]any{
		"query":   map[string]int{"limit": 2},
		"queries": []any{map[string]any{"organizationIdQuery": map[string]string{"organizationId": organizationID}}, candidate},
	}, &found)
	if err != nil || len(found.Result) != 1 {
		return "", err
	}
	u := found.Result[0]
	if !identifier(u.UserID, 128) || u.State != "USER_STATE_ACTIVE" || u.Machine != nil ||
		u.Details.ResourceOwner != organizationID || u.Human == nil || !u.Human.Email.IsVerified || emailDomain(u.Human.Email.Email) == "" {
		return "", nil
	}
	candidates := append([]string{u.Human.Email.Email, u.PreferredLoginName}, u.LoginNames...)
	if slices.ContainsFunc(candidates, func(value string) bool { return strings.EqualFold(value, identifierValue) }) {
		return u.UserID, nil
	}
	return "", nil
}

func (p *ZitadelProvider) StartRecovery(ctx context.Context, identifierValue string) (string, error) {
	recovery := p.config.Recovery
	if recovery == nil {
		return "", contract.ErrUnavailable
	}
	settings, err := p.allowPassword(ctx, recovery.OrganizationID)
	if err != nil {
		return "", err
	}
	if settings.HidePasswordReset {
		return "", contract.ErrUnauthenticated
	}
	subject, err := p.findRecoveryUser(ctx, identifierValue, recovery.OrganizationID)
	if err != nil || subject == "" {
		return "", err
	}
	err = p.api(ctx, "/v2/users/"+subject+"/password_reset", "", map[string]any{"sendLink": map[string]string{
		"notificationType": "NOTIFICATION_TYPE_Email", "urlTemplate": recovery.ResetURL + "?code={{.Code}}",
	}}, &map[string]any{})
	if errors.Is(err, contract.ErrUnauthenticated) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	return subject, nil
}

func (p *ZitadelProvider) FinishRecovery(ctx context.Context, subject, code, password string) error {
	recovery := p.config.Recovery
	if recovery == nil || !identifier(subject, 128) {
		return contract.ErrUnauthenticated
	}
	settings, err := p.allowPassword(ctx, recovery.OrganizationID)
	if err != nil {
		return err
	}
	if settings.HidePasswordReset {
		return contract.ErrUnauthenticated
	}
	var profile struct{ User zitadelUser }
	if err := p.api(ctx, "/v2/users/"+subject, "", nil, &profile); err != nil {
		return err
	}
	u := profile.User
	if u.UserID != subject || u.Details.ResourceOwner != recovery.OrganizationID || u.State != "USER_STATE_ACTIVE" ||
		u.Machine != nil || u.Human == nil || !u.Human.Email.IsVerified || emailDomain(u.Human.Email.Email) == "" {
		return contract.ErrUnauthenticated
	}
	return p.api(ctx, "/v2/users/"+subject+"/password", "", map[string]any{
		"verificationCode": code, "newPassword": map[string]any{"password": password, "changeRequired": false},
	}, &map[string]any{})
}
