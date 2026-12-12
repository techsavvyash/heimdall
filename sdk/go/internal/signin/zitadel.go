package signin

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"time"

	"github.com/techsavvyash/heimdall/sdk/go/internal/binding"
	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
	"github.com/techsavvyash/heimdall/sdk/go/internal/identity"
)

type PasswordRegistration struct{ OrganizationID, VerificationURL string }
type PasswordRecovery struct{ OrganizationID, ResetURL string }
type IntrospectionCredentials struct{ ClientID, ClientSecret string }

type ZitadelConfig struct {
	Issuer, Audience, TransportProfile, LoginCredential, ZitadelAPIAudience, FederationCallbackURI string
	Clients                                                                                        []ClientRegistration
	Introspection                                                                                  IntrospectionCredentials
	Registration                                                                                   *PasswordRegistration
	Recovery                                                                                       *PasswordRecovery
}

type zitadelClient struct {
	registration ClientRegistration
	endpoint     *identity.TokenEndpoint
}

type ZitadelProvider struct {
	config     ZitadelConfig
	provider   *http.Client
	metadata   identity.OIDCMetadata
	verifier   *identity.TokenVerifier
	federation *identity.ZitadelFederation
	clients    map[string]zitadelClient
}

type zitadelUser struct {
	UserID, PreferredLoginName, State string
	LoginNames                        []string
	Details                           struct{ ResourceOwner string }
	Human                             *struct {
		Email struct {
			Email      string
			IsVerified bool
		}
		PasswordChangeRequired bool
	}
	Machine json.RawMessage
}

type loginSettings struct {
	AllowUsernamePassword, AllowRegister, AllowExternalIDP, ForceMFA, ForceMFALocalOnly, HidePasswordReset bool
	AllowLocalAuthentication                                                                               *bool
}

func NewZitadelProvider(ctx context.Context, cfg ZitadelConfig) (*ZitadelProvider, error) {
	if cfg.TransportProfile == "" {
		cfg.TransportProfile = "production"
	}
	if ctx == nil || contract.ValidateEndpoint(cfg.Issuer, cfg.TransportProfile) != nil ||
		!identifier(cfg.Audience, 128) || !identifier(cfg.ZitadelAPIAudience, 128) ||
		!visible(cfg.LoginCredential, 4096) || !contract.ValidClientID(cfg.Introspection.ClientID) ||
		!visible(cfg.Introspection.ClientSecret, 4096) || len(cfg.Clients) == 0 {
		return nil, contract.ErrInvalidArgument
	}
	issuer, err := url.Parse(cfg.Issuer)
	if err != nil || issuer.Scheme+"://"+issuer.Host != cfg.Issuer ||
		(issuer.Scheme == "https" && issuer.Port() == "443") || (issuer.Scheme == "http" && issuer.Port() == "80") {
		return nil, contract.ErrInvalidArgument
	}
	if cfg.FederationCallbackURI != "" && contract.ValidateEndpoint(cfg.FederationCallbackURI, cfg.TransportProfile) != nil {
		return nil, contract.ErrInvalidArgument
	}
	if cfg.Registration != nil {
		registration := *cfg.Registration
		if !identifier(registration.OrganizationID, 128) || contract.ValidateEndpoint(registration.VerificationURL, cfg.TransportProfile) != nil {
			return nil, contract.ErrInvalidArgument
		}
		cfg.Registration = &registration
	}
	if cfg.Recovery != nil {
		recovery := *cfg.Recovery
		if !identifier(recovery.OrganizationID, 128) || contract.ValidateEndpoint(recovery.ResetURL, cfg.TransportProfile) != nil {
			return nil, contract.ErrInvalidArgument
		}
		cfg.Recovery = &recovery
	}
	metadata, err := identity.DiscoverOIDC(ctx, cfg.Issuer, cfg.TransportProfile)
	if err != nil {
		return nil, err
	}
	verifier, err := identity.NewTokenVerifier(identity.Config{
		Issuer: cfg.Issuer, Audience: cfg.Audience, JWKSURI: metadata.JWKSURI, Profile: cfg.TransportProfile,
	}, nil)
	if err != nil {
		return nil, err
	}
	federation, err := identity.NewZitadelFederation(cfg.Issuer, cfg.LoginCredential)
	if err != nil {
		return nil, err
	}
	clients := make(map[string]zitadelClient, len(cfg.Clients))
	for _, registration := range cfg.Clients {
		if err := validateClient(registration, cfg.TransportProfile == "loopback"); err != nil {
			return nil, err
		}
		if _, found := clients[registration.ClientID]; found {
			return nil, contract.ErrInvalidArgument
		}
		endpoint, err := identity.NewTokenEndpoint(metadata, registration.ClientID, registration.ClientSecret)
		if err != nil {
			return nil, err
		}
		clients[registration.ClientID] = zitadelClient{registration, endpoint}
	}
	return &ZitadelProvider{
		config: cfg, metadata: metadata, verifier: verifier, federation: federation, clients: clients,
		provider: &http.Client{Timeout: 5 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }},
	}, nil
}

func (p *ZitadelProvider) SupportsRegistration() bool { return p.config.Registration != nil }
func (p *ZitadelProvider) SupportsRecovery() bool     { return p.config.Recovery != nil }
func (p *ZitadelProvider) SupportsFederation() bool   { return p.config.FederationCallbackURI != "" }

func (p *ZitadelProvider) AuthorizationURL(client ClientRegistration, input Authorization) (string, error) {
	enrolled, ok := p.clients[client.ClientID]
	if !ok || enrolled.registration != client {
		return "", contract.ErrInvalidArgument
	}
	target, _ := url.Parse(p.metadata.AuthorizationEndpoint)
	scope := "openid profile email offline_access urn:zitadel:iam:org:project:id:" + p.config.Audience +
		":aud urn:zitadel:iam:org:project:id:zitadel:aud"
	if input.OrganizationID != "" {
		scope += " urn:zitadel:iam:org:id:" + input.OrganizationID
	}
	target.RawQuery = url.Values{
		"client_id": {client.ClientID}, "redirect_uri": {client.RedirectURI}, "response_type": {"code"},
		"state": {input.State}, "nonce": {input.Nonce}, "code_challenge": {input.Challenge},
		"code_challenge_method": {"S256"}, "scope": {scope},
	}.Encode()
	return target.String(), nil
}

func (p *ZitadelProvider) request(ctx context.Context, method, target string, body io.Reader) (*http.Request, error) {
	u, err := url.Parse(target)
	if err != nil || u.Scheme+"://"+u.Host != p.config.Issuer || u.User != nil || u.Fragment != "" {
		return nil, contract.ErrUnavailable
	}
	req, err := http.NewRequestWithContext(ctx, method, target, body)
	if err != nil {
		return nil, contract.ErrUnavailable
	}
	req.GetBody = nil
	return req, nil
}

func (p *ZitadelProvider) call(req *http.Request) (*http.Response, error) {
	if err := contract.CheckCancellation(req.Context()); err != nil {
		return nil, err
	}
	resp, err := p.provider.Do(req)
	if err != nil {
		return nil, storageFailure(req.Context())
	}
	return resp, nil
}

func readJSON(ctx context.Context, resp *http.Response, result any) error {
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 65537))
	if err != nil {
		return storageFailure(ctx)
	}
	if len(raw) > 65536 || !bytes.HasPrefix(bytes.TrimSpace(raw), []byte("{")) || !contract.ValidJSONUnicode(raw) ||
		json.Unmarshal(raw, result) != nil {
		return contract.ErrUnavailable
	}
	return contract.CheckCancellation(ctx)
}

func (p *ZitadelProvider) api(ctx context.Context, path, credential string, body, result any) error {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	method := http.MethodGet
	var reader io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			return contract.ErrInvalidArgument
		}
		method, reader = http.MethodPost, bytes.NewReader(raw)
	}
	req, err := p.request(ctx, method, p.config.Issuer+path, reader)
	if err != nil {
		return err
	}
	if credential == "" {
		credential = p.config.LoginCredential
	}
	req.Header.Set("Authorization", "Bearer "+credential)
	req.Header.Set("Accept", "application/json")
	req.Header.Set("Content-Type", "application/json")
	resp, err := p.call(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	switch resp.StatusCode {
	case 200, 201:
		return readJSON(ctx, resp, result)
	case 400, 401, 404, 409:
		return contract.ErrUnauthenticated
	default:
		return contract.ErrUnavailable
	}
}

// ActiveParticipant performs a fresh service-authenticated lookup for a human
// grantor who is not presenting a session in the current request.
func (p *ZitadelProvider) ActiveParticipant(ctx context.Context, subject string) (bool, error) {
	if !identifier(subject, 128) || strings.HasPrefix(subject, "heimdall_agent_") {
		return false, nil
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	req, err := p.request(ctx, http.MethodGet, p.config.Issuer+"/v2/users/"+subject, nil)
	if err != nil {
		return false, err
	}
	req.Header.Set("Authorization", "Bearer "+p.config.LoginCredential)
	req.Header.Set("Accept", "application/json")
	resp, err := p.call(req)
	if err != nil {
		return false, err
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound {
		return false, nil
	}
	if resp.StatusCode != http.StatusOK {
		return false, contract.ErrUnavailable
	}
	var result struct{ User zitadelUser }
	if err = readJSON(ctx, resp, &result); err != nil {
		return false, err
	}
	u := result.User
	if u.UserID != subject || u.State == "" {
		return false, contract.ErrUnavailable
	}
	return u.State == "USER_STATE_ACTIVE" && u.Human != nil && !u.Human.PasswordChangeRequired && u.Machine == nil && identifier(u.Details.ResourceOwner, 128), nil
}

func (p *ZitadelProvider) redirect(ctx context.Context, target string) (*url.URL, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	req, err := p.request(ctx, http.MethodGet, target, nil)
	if err != nil {
		return nil, err
	}
	resp, err := p.call(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if !slices.Contains([]int{302, 303, 307, 308}, resp.StatusCode) || !visible(resp.Header.Get("Location"), 16384) {
		return nil, contract.ErrUnavailable
	}
	redirect, err := resp.Location()
	if err != nil || redirect.User != nil || redirect.Fragment != "" {
		return nil, contract.ErrUnavailable
	}
	return redirect, nil
}

func (p *ZitadelProvider) loginSettings(ctx context.Context, organization string) (loginSettings, error) {
	if !identifier(organization, 128) {
		return loginSettings{}, contract.ErrUnavailable
	}
	var response struct{ Settings *loginSettings }
	err := p.api(ctx, "/v2/settings/login?ctx.orgId="+organization, "", nil, &response)
	if err != nil {
		return loginSettings{}, err
	}
	if response.Settings == nil || response.Settings.ForceMFA {
		return loginSettings{}, contract.ErrUnauthenticated
	}
	return *response.Settings, nil
}

func (p *ZitadelProvider) allowPassword(ctx context.Context, organization string) (loginSettings, error) {
	settings, err := p.loginSettings(ctx, organization)
	if err != nil {
		return loginSettings{}, err
	}
	if !settings.AllowUsernamePassword || (settings.AllowLocalAuthentication != nil && !*settings.AllowLocalAuthentication) ||
		settings.ForceMFALocalOnly {
		return loginSettings{}, contract.ErrUnauthenticated
	}
	return settings, nil
}

func (p *ZitadelProvider) productCallback(ctx context.Context, authRequest, sessionID, sessionToken string, client ClientRegistration, state string) (string, error) {
	var attached struct{ CallbackURL string }
	err := p.api(ctx, "/v2/oidc/auth_requests/"+authRequest, "", map[string]any{
		"session": map[string]string{"sessionId": sessionID, "sessionToken": sessionToken},
	}, &attached)
	if err != nil {
		return "", err
	}
	if !visible(attached.CallbackURL, 16384) {
		return "", contract.ErrUnavailable
	}
	target, err := url.Parse(attached.CallbackURL)
	if err != nil {
		return "", contract.ErrUnavailable
	}
	for hops := 0; hops < 4 && target.Scheme+"://"+target.Host == p.config.Issuer &&
		strings.SplitN(target.String(), "?", 2)[0] != client.RedirectURI; hops++ {
		target, err = p.redirect(ctx, target.String())
		if err != nil {
			return "", err
		}
	}
	values, err := callback(target.String(), client.RedirectURI, state, p.config.Issuer)
	if err != nil || !visible(one(values, "code"), 4096) {
		return "", contract.ErrUnauthenticated
	}
	return target.String(), nil
}

func (p *ZitadelProvider) Password(ctx context.Context, input PasswordInput) (ProviderRedirect, error) {
	login, err := p.redirect(ctx, input.AuthorizationURL)
	if err != nil {
		return ProviderRedirect{}, err
	}
	requestID := one(login.Query(), "authRequest")
	if !identifier(requestID, 200) || !strings.HasPrefix(requestID, "V2_") {
		return ProviderRedirect{}, contract.ErrUnavailable
	}
	user := map[string]string{"loginName": input.Identifier}
	if input.Subject != "" {
		user = map[string]string{"userId": input.Subject}
	}
	var created struct{ SessionID, SessionToken string }
	err = p.api(ctx, "/v2/sessions", "", map[string]any{
		"checks":   map[string]any{"user": user, "password": map[string]string{"password": input.Password}},
		"lifetime": "3600s",
	}, &created)
	if err != nil {
		return ProviderRedirect{}, err
	}
	if !identifier(created.SessionID, 128) || !visible(created.SessionToken, 500) {
		return ProviderRedirect{}, contract.ErrUnavailable
	}
	var queried struct {
		Session struct {
			ID      string
			Factors struct {
				User     struct{ ID, OrganizationID string }
				Password struct{ VerifiedAt time.Time }
				Intent   json.RawMessage
			}
		}
	}
	if err := p.api(ctx, "/v2/sessions/"+created.SessionID, "", nil, &queried); err != nil {
		return ProviderRedirect{}, err
	}
	factors := queried.Session.Factors
	subject, organization, verifiedAt := factors.User.ID, factors.User.OrganizationID, factors.Password.VerifiedAt.UnixMilli()
	if queried.Session.ID != created.SessionID || !identifier(subject, 128) || !identifier(organization, 128) ||
		!timestamp(verifiedAt) || factors.Intent != nil ||
		(input.OrganizationID != "" && input.OrganizationID != organization) || (input.Subject != "" && input.Subject != subject) {
		return ProviderRedirect{}, contract.ErrUnauthenticated
	}
	if _, err := p.allowPassword(ctx, organization); err != nil {
		return ProviderRedirect{}, err
	}
	var profile struct{ User zitadelUser }
	if err := p.api(ctx, "/v2/users/"+subject, "", nil, &profile); err != nil {
		return ProviderRedirect{}, err
	}
	person := profile.User
	if person.UserID != subject || person.State != "USER_STATE_ACTIVE" || person.Machine != nil ||
		person.Human == nil || person.Human.PasswordChangeRequired || person.Details.ResourceOwner != organization {
		return ProviderRedirect{}, contract.ErrUnauthenticated
	}
	// Newly registered humans are active at the issuer before verification.
	// They cannot bypass email verification through the ordinary password flow.
	if p.config.Registration != nil && p.config.Registration.OrganizationID == organization &&
		(!person.Human.Email.IsVerified || emailDomain(person.Human.Email.Email) == "") {
		return ProviderRedirect{}, contract.ErrUnauthenticated
	}
	var authMethods struct{ AuthMethodTypes []string }
	if err := p.api(ctx, "/v2/users/"+subject+"/authentication_methods", "", nil, &authMethods); err != nil {
		return ProviderRedirect{}, err
	}
	if authMethods.AuthMethodTypes == nil {
		return ProviderRedirect{}, contract.ErrUnauthenticated
	}
	for _, method := range authMethods.AuthMethodTypes {
		switch method {
		case "AUTHENTICATION_METHOD_TYPE_PASSWORD", "AUTHENTICATION_METHOD_TYPE_IDP", "AUTHENTICATION_METHOD_TYPE_PASSKEY":
		default:
			return ProviderRedirect{}, contract.ErrUnauthenticated
		}
	}
	location, err := p.productCallback(ctx, requestID, created.SessionID, created.SessionToken, input.Client, input.State)
	if err != nil {
		return ProviderRedirect{}, err
	}
	return ProviderRedirect{URL: location, Session: ProviderSession{subject, created.SessionID, verifiedAt}}, nil
}

func (p *ZitadelProvider) StartFederation(ctx context.Context, input FederationStart) (PreparedFederation, error) {
	if !p.SupportsFederation() {
		return PreparedFederation{}, contract.ErrUnavailable
	}
	settings, err := p.loginSettings(ctx, input.Policy.OrganizationID)
	if err != nil {
		return PreparedFederation{}, err
	}
	if !settings.AllowExternalIDP {
		return PreparedFederation{}, contract.ErrUnauthenticated
	}
	callback := p.config.FederationCallbackURI + "?" + url.Values{"state": {input.State}}.Encode()
	started, err := p.federation.Start(ctx, input.AuthorizationURL, callback, input.Policy.ProviderID, input.Policy.Protocol)
	if err != nil {
		return PreparedFederation{}, err
	}
	return PreparedFederation(started), nil
}

func (p *ZitadelProvider) FinishFederation(ctx context.Context, input FederationFinish) (ProviderRedirect, error) {
	if !p.SupportsFederation() {
		return ProviderRedirect{}, contract.ErrUnavailable
	}
	values, err := callback(input.CallbackURL, p.config.FederationCallbackURI, input.State, p.config.Issuer)
	token := one(values, "token")
	if err != nil || one(values, "id") != input.IntentID || !visible(token, 500) {
		return ProviderRedirect{}, contract.ErrUnauthenticated
	}
	settings, err := p.loginSettings(ctx, input.Policy.OrganizationID)
	if err != nil {
		return ProviderRedirect{}, err
	}
	if !settings.AllowExternalIDP {
		return ProviderRedirect{}, contract.ErrUnauthenticated
	}
	result, err := p.federation.Finish(ctx, identity.FederationCallback{
		IntentID: input.IntentID, IntentToken: token, AuthRequestID: input.AuthRequestID, State: input.State,
		RedirectURI: input.Client.RedirectURI, ProviderID: input.Policy.ProviderID, Protocol: input.Policy.Protocol,
		OrganizationID: input.Policy.OrganizationID,
	})
	if err != nil {
		return ProviderRedirect{}, err
	}
	return ProviderRedirect{
		URL:     input.Client.RedirectURI + "?" + url.Values{"code": {result.Code}, "state": {input.State}}.Encode(),
		Session: ProviderSession{result.Binding.Subject, result.Binding.SessionID, result.Binding.VerifiedAt}, UpstreamSubject: result.UpstreamSubject,
	}, nil
}

func (p *ZitadelProvider) Exchange(ctx context.Context, input ExchangeInput) (LoginTokens, error) {
	client, ok := p.clients[input.Client.ClientID]
	if !ok || client.registration != input.Client {
		return LoginTokens{}, contract.ErrUnauthenticated
	}
	tokens, err := client.endpoint.Exchange(ctx, input.Code, input.Client.RedirectURI, input.Verifier)
	if err != nil {
		return LoginTokens{}, err
	}
	id, err := p.verifier.VerifyIDToken(ctx, tokens.IDToken, input.Client.ClientID, input.Nonce, tokens.AccessToken,
		p.config.ZitadelAPIAudience, &input.Session, p.registeredAudiences()...)
	if err != nil {
		return LoginTokens{}, err
	}
	if !timestamp(id.AuthenticatedAt()) {
		return LoginTokens{}, contract.ErrUnauthenticated
	}
	return LoginTokens{VerifiedIdentity{id.Issuer(), id.Subject()}, id.AuthenticatedAt(), tokens.AccessToken, tokens.RefreshToken}, nil
}

// ZITADEL includes all applications in the project audience. The authorized
// party must remain the exact client even when its registered peers appear.
func (p *ZitadelProvider) registeredAudiences() []string {
	values := make([]string, 0, len(p.clients)+1)
	for clientID := range p.clients {
		values = append(values, clientID)
	}
	return append(values, p.config.Introspection.ClientID)
}

func (p *ZitadelProvider) Observe(ctx context.Context, token, clientID string) (ObservedAccess, error) {
	signed, err := p.verifier.Verify(ctx, token)
	if err != nil {
		return ObservedAccess{}, err
	}
	if signed.ClientID() != clientID || !identifier(signed.Subject(), 128) {
		return ObservedAccess{}, contract.ErrUnauthenticated
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	body := url.Values{"token": {token}, "token_type_hint": {"access_token"}}
	req, err := p.request(ctx, http.MethodPost, p.metadata.IntrospectionEndpoint, strings.NewReader(body.Encode()))
	if err != nil {
		return ObservedAccess{}, err
	}
	formEncode := func(value string) string {
		return strings.NewReplacer("~", "%7E", "%2A", "*").Replace(url.QueryEscape(value))
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("Accept", "application/json")
	req.SetBasicAuth(formEncode(p.config.Introspection.ClientID), formEncode(p.config.Introspection.ClientSecret))
	resp, err := p.call(req)
	if err != nil {
		return ObservedAccess{}, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return ObservedAccess{}, contract.ErrUnavailable
	}
	var live struct {
		Active   bool
		Iss, Sub string
		ClientID string `json:"client_id"`
		Exp      int64
		Aud      json.RawMessage
	}
	if err := readJSON(ctx, resp, &live); err != nil {
		return ObservedAccess{}, err
	}
	var audiences []string
	var audience string
	if json.Unmarshal(live.Aud, &audience) == nil && audience != "" {
		audiences = []string{audience}
	} else if json.Unmarshal(live.Aud, &audiences) != nil {
		return ObservedAccess{}, contract.ErrUnauthenticated
	}
	if !live.Active || live.Iss != signed.Issuer() || live.Sub != signed.Subject() || live.ClientID != clientID ||
		!timestamp(live.Exp) || live.Exp > maxSafeMS/1000 || live.Exp*1000 != signed.ExpiresAt() ||
		!slices.Contains(audiences, p.config.Audience) {
		return ObservedAccess{}, contract.ErrUnauthenticated
	}
	for _, audience := range audiences {
		if !visible(audience, 2048) {
			return ObservedAccess{}, contract.ErrUnauthenticated
		}
	}
	var profile struct{ User zitadelUser }
	if err := p.api(ctx, "/v2/users/"+signed.Subject(), token, nil, &profile); err != nil {
		return ObservedAccess{}, err
	}
	u := profile.User
	if u.UserID != signed.Subject() || u.State != "USER_STATE_ACTIVE" || u.Human == nil ||
		u.Machine != nil || !identifier(u.Details.ResourceOwner, 128) {
		return ObservedAccess{}, contract.ErrUnauthenticated
	}
	var email string
	if u.Human.Email.IsVerified && emailDomain(u.Human.Email.Email) != "" {
		email = u.Human.Email.Email
	}
	return ObservedAccess{
		VerifiedIdentity: VerifiedIdentity{signed.Issuer(), signed.Subject()}, ClientID: clientID,
		OrganizationID: u.Details.ResourceOwner, VerifiedEmail: email, Audience: audiences,
		Kind: binding.HumanEvidence, Active: true, ExpiresAt: signed.ExpiresAt(),
	}, nil
}
