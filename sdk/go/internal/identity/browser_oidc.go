package identity

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

type BrowserOIDCConfig struct {
	Issuer, Profile, ClientID, Audience, ClientSecret, RedirectURI string
	ZitadelAPIAudience                                             string
}

type BrowserOIDC struct {
	endpoint              *TokenEndpoint
	authorizationEndpoint string
	config                BrowserOIDCConfig
	verifier              *TokenVerifier
}

var federationOrganizationID = regexp.MustCompile(`^[A-Za-z0-9_-]{1,128}$`)

func visibleToken(value string, max int) bool {
	if len(value) == 0 || len(value) > max {
		return false
	}
	for i := range len(value) {
		if value[i] < 0x21 || value[i] > 0x7e {
			return false
		}
	}
	return true
}

func NewBrowserOIDC(ctx context.Context, config BrowserOIDCConfig) (*BrowserOIDC, error) {
	if contract.ValidateEndpoint(config.RedirectURI, config.Profile) != nil ||
		!visibleToken(config.ClientID, 128) || !visibleToken(config.ClientSecret, 4096) || (config.ZitadelAPIAudience != "" && !visibleToken(config.ZitadelAPIAudience, 128)) {
		return nil, contract.ErrInvalidArgument
	}
	metadata, err := DiscoverOIDC(ctx, config.Issuer, config.Profile)
	if err != nil {
		return nil, err
	}
	verifier, err := NewTokenVerifier(Config{Issuer: config.Issuer, Audience: config.Audience, JWKSURI: metadata.JWKSURI, Profile: config.Profile}, nil)
	if err != nil {
		return nil, err
	}
	endpoint, err := NewTokenEndpoint(metadata, config.ClientID, config.ClientSecret)
	if err != nil {
		return nil, err
	}
	return &BrowserOIDC{endpoint, metadata.AuthorizationEndpoint, config, verifier}, nil
}

func (b *BrowserOIDC) AuthorizationURL(state, nonce, pkceChallenge string) string {
	return b.authorizationURL(state, nonce, pkceChallenge, "")
}

func (b *BrowserOIDC) FederatedAuthorizationURL(state, nonce, pkceChallenge, organizationID string) (string, error) {
	if !federationOrganizationID.MatchString(organizationID) {
		return "", contract.ErrInvalidArgument
	}
	return b.authorizationURL(state, nonce, pkceChallenge, organizationID), nil
}

func (b *BrowserOIDC) authorizationURL(state, nonce, pkceChallenge, organizationID string) string {
	target, _ := url.Parse(b.authorizationEndpoint)
	scope := "openid profile offline_access urn:zitadel:iam:org:project:id:" + b.config.Audience + ":aud"
	if b.config.ZitadelAPIAudience != "" {
		scope += " urn:zitadel:iam:org:project:id:zitadel:aud"
	}
	if organizationID != "" {
		scope += " urn:zitadel:iam:org:id:" + organizationID
	}
	target.RawQuery = url.Values{
		"client_id": {b.config.ClientID}, "redirect_uri": {b.config.RedirectURI}, "response_type": {"code"},
		"scope": {scope},
		"state": {state}, "nonce": {nonce}, "code_challenge": {pkceChallenge}, "code_challenge_method": {"S256"},
	}.Encode()
	return target.String()
}

type BrowserTokens struct {
	Identity                  *VerifiedToken
	AccessToken, RefreshToken string
	AccessExpiresAt           int64
}

// Exchange dispatches a single code request after the callback confirms its claim.
func (b *BrowserOIDC) Exchange(ctx context.Context, code string, claim func() (nonce, pkceVerifier string, err error)) (*BrowserTokens, error) {
	return b.exchange(ctx, code, claim, nil)
}

func (b *BrowserOIDC) ExchangeFederated(ctx context.Context, code, nonce, verifier string, binding FederatedSessionBinding) (*BrowserTokens, error) {
	return b.exchange(ctx, code, func() (string, string, error) { return nonce, verifier, nil }, &binding)
}

func (b *BrowserOIDC) exchange(ctx context.Context, code string, claim func() (nonce, pkceVerifier string, err error), federation *FederatedSessionBinding) (*BrowserTokens, error) {
	if err := contract.CheckCancellation(ctx); err != nil {
		return nil, err
	}
	if !visibleToken(code, 4096) {
		return nil, contract.ErrUnauthenticated
	}
	nonce, verifier, err := claim()
	if err != nil {
		return nil, err
	}
	tokens, err := b.endpoint.Exchange(ctx, code, b.config.RedirectURI, verifier)
	if err != nil {
		return nil, err
	}
	identity, err := b.verifier.VerifyIDToken(ctx, tokens.IDToken, b.config.ClientID, nonce, tokens.AccessToken, b.config.ZitadelAPIAudience, federation)
	if err != nil {
		return nil, err
	}
	access, err := b.verifier.Verify(ctx, tokens.AccessToken)
	if err != nil {
		return nil, err
	}
	if identity.Subject() != access.Subject() {
		return nil, contract.ErrUnauthenticated
	}
	return &BrowserTokens{identity, tokens.AccessToken, tokens.RefreshToken, access.ExpiresAt()}, nil
}

func (b *BrowserOIDC) Refresh(ctx context.Context, refreshToken string) (string, string, error) {
	return b.endpoint.Refresh(ctx, refreshToken)
}

// TokenEndpoint exchanges grants against the same issuer selected during discovery.
type TokenEndpoint struct {
	url, revocationURL, clientID, secret string
	client                               *http.Client
}

func NewTokenEndpoint(metadata OIDCMetadata, clientID, secret string) (*TokenEndpoint, error) {
	if !visibleToken(clientID, 128) || (secret != "" && !visibleToken(secret, 4096)) || contract.ValidateEndpoint(metadata.Issuer, "loopback") != nil || contract.ValidateEndpoint(metadata.TokenEndpoint, "loopback") != nil {
		return nil, contract.ErrInvalidArgument
	}
	issuer, _ := url.Parse(metadata.Issuer)
	target, _ := url.Parse(metadata.TokenEndpoint)
	if !sameOrigin(issuer, target) {
		return nil, contract.ErrInvalidArgument
	}
	if metadata.RevocationEndpoint != "" {
		revocation, err := url.Parse(metadata.RevocationEndpoint)
		if err != nil || contract.ValidateEndpoint(metadata.RevocationEndpoint, "loopback") != nil || !sameOrigin(issuer, revocation) {
			return nil, contract.ErrInvalidArgument
		}
	}
	return &TokenEndpoint{metadata.TokenEndpoint, metadata.RevocationEndpoint, clientID, secret, &http.Client{Timeout: 5 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}}, nil
}

func (b *TokenEndpoint) Exchange(ctx context.Context, code, redirectURI, verifier string) (tokenResponse, error) {
	if !visibleToken(code, 4096) || !visibleToken(redirectURI, 2048) || !visibleToken(verifier, 128) {
		return tokenResponse{}, contract.ErrUnauthenticated
	}
	tokens, err := b.requestTokens(ctx, url.Values{"grant_type": {"authorization_code"}, "code": {code}, "redirect_uri": {redirectURI}, "code_verifier": {verifier}})
	if err != nil {
		return tokenResponse{}, err
	}
	if !visibleToken(tokens.IDToken, 16384) {
		return tokenResponse{}, contract.ErrUnavailable
	}
	return tokens, nil
}

type tokenResponse struct {
	AccessToken  string `json:"access_token"`
	IDToken      string `json:"id_token"`
	RefreshToken string `json:"refresh_token"`
	TokenType    string `json:"token_type"`
}

// Refresh returns rotating token material. The session layer verifies and audits
// the new access token against the original session identity before persisting it.
func (b *TokenEndpoint) Refresh(ctx context.Context, refreshToken string) (access, replacement string, err error) {
	if !visibleToken(refreshToken, 16384) {
		return "", "", contract.ErrUnauthenticated
	}
	tokens, err := b.requestTokens(ctx, url.Values{"grant_type": {"refresh_token"}, "refresh_token": {refreshToken}})
	if err != nil {
		return "", "", err
	}
	if tokens.RefreshToken == "" || tokens.RefreshToken == refreshToken {
		return "", "", contract.ErrUnauthenticated
	}
	return tokens.AccessToken, tokens.RefreshToken, nil
}

func (b *TokenEndpoint) requestTokens(ctx context.Context, form url.Values) (tokenResponse, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	response, err := b.requestForm(ctx, b.url, form)
	if err != nil {
		return tokenResponse{}, err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK && response.StatusCode != http.StatusBadRequest {
		return tokenResponse{}, contract.ErrUnavailable
	}
	raw, err := io.ReadAll(io.LimitReader(response.Body, 65537))
	if cancellation := contract.CheckCancellation(ctx); cancellation != nil {
		return tokenResponse{}, cancellation
	}
	var fields map[string]json.RawMessage
	if err != nil || len(raw) > 65536 || !contract.ValidJSONUnicode(raw) || json.Unmarshal(raw, &fields) != nil || fields == nil {
		return tokenResponse{}, contract.ErrUnavailable
	}
	if response.StatusCode == http.StatusBadRequest {
		var code string
		if json.Unmarshal(fields["error"], &code) == nil && code == "invalid_grant" {
			return tokenResponse{}, contract.ErrUnauthenticated
		}
	}
	var tokens tokenResponse
	if response.StatusCode != http.StatusOK || fields["error"] != nil ||
		json.Unmarshal(fields["token_type"], &tokens.TokenType) != nil || !strings.EqualFold(tokens.TokenType, "bearer") ||
		json.Unmarshal(fields["access_token"], &tokens.AccessToken) != nil || !visibleToken(tokens.AccessToken, 16384) ||
		(form.Get("grant_type") == "authorization_code" && json.Unmarshal(fields["id_token"], &tokens.IDToken) != nil) ||
		(fields["refresh_token"] != nil &&
			(json.Unmarshal(fields["refresh_token"], &tokens.RefreshToken) != nil || !visibleToken(tokens.RefreshToken, 16384))) {
		return tokenResponse{}, contract.ErrUnavailable
	}
	return tokens, nil
}

// RevokeRefresh submits the exact credential from one bound session. The
// caller decides whether the response proves that its latest rotation is known.
func (b *TokenEndpoint) RevokeRefresh(ctx context.Context, refreshToken string) error {
	if b.revocationURL == "" || !visibleToken(refreshToken, 16384) {
		return contract.ErrUnavailable
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	response, err := b.requestForm(ctx, b.revocationURL, url.Values{"token": {refreshToken}, "token_type_hint": {"refresh_token"}})
	if err != nil {
		return err
	}
	defer response.Body.Close()
	if err := contract.CheckCancellation(ctx); err != nil {
		return err
	}
	if response.StatusCode != http.StatusOK {
		return contract.ErrUnavailable
	}
	return nil
}

func (b *TokenEndpoint) requestForm(ctx context.Context, endpoint string, form url.Values) (*http.Response, error) {
	if err := contract.CheckCancellation(ctx); err != nil {
		return nil, err
	}
	if b.secret == "" {
		form.Set("client_id", b.clientID)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, strings.NewReader(form.Encode()))
	if err != nil {
		return nil, contract.ErrUnavailable
	}
	req.GetBody = nil
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("Accept", "application/json")
	formEncode := func(value string) string {
		return strings.NewReplacer("~", "%7E", "%2A", "*").Replace(url.QueryEscape(value))
	}
	if b.secret != "" {
		req.SetBasicAuth(formEncode(b.clientID), formEncode(b.secret))
	}
	response, err := b.client.Do(req)
	if err != nil {
		if err := contract.CheckCancellation(ctx); err != nil {
			return nil, err
		}
		return nil, contract.ErrUnavailable
	}
	return response, nil
}
