package identity

import (
	"context"
	"encoding/base64"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

// OAuthTokenConfig pins the issuer and its access-token introspection endpoint.
// The introspection endpoint must distinguish access tokens from other credentials.
// ClientID and ClientSecret authenticate this resource server to the issuer.
type OAuthTokenConfig struct {
	Issuer, Resource, JWKSURI, IntrospectionEndpoint, ClientID, Profile, Format string
	ClientSecret                                                                func(context.Context) (string, error)
}

// OAuthProof contains verified resource-token evidence for this request.
type OAuthProof struct {
	Subject, ClientID, TokenID string
	GrantedScopes              []string
	ExpiresAt                  int64
}

type OAuthTokenVerifier struct {
	config OAuthTokenConfig
	now    func() time.Time
	jwt    *TokenVerifier
	client *http.Client
}

func NewOAuthTokenVerifier(config OAuthTokenConfig, now func() time.Time) (*OAuthTokenVerifier, error) {
	if config.Format != "jwt" && config.Format != "opaque" ||
		!contract.ValidClientID(config.ClientID) || config.ClientSecret == nil {
		return nil, contract.ErrInvalidArgument
	}
	for _, value := range []string{config.Issuer, config.Resource, config.IntrospectionEndpoint} {
		if err := contract.ValidateEndpoint(value, config.Profile); err != nil {
			return nil, err
		}
	}
	issuer, _ := url.Parse(config.Issuer)
	introspection, _ := url.Parse(config.IntrospectionEndpoint)
	if !sameOrigin(issuer, introspection) {
		return nil, contract.ErrInvalidArgument
	}
	if now == nil {
		now = time.Now
	}
	verifier := &OAuthTokenVerifier{config: config, now: now}
	if config.Format == "jwt" {
		tokens, err := NewTokenVerifier(Config{
			Issuer: config.Issuer, Audience: config.Resource, JWKSURI: config.JWKSURI, Profile: config.Profile,
		}, now)
		if err != nil {
			return nil, err
		}
		verifier.jwt = tokens
		verifier.client = tokens.client
		return verifier, nil
	}
	if config.JWKSURI != "" {
		if err := contract.ValidateEndpoint(config.JWKSURI, config.Profile); err != nil {
			return nil, err
		}
		jwks, _ := url.Parse(config.JWKSURI)
		if !sameOrigin(issuer, jwks) {
			return nil, contract.ErrInvalidArgument
		}
	}
	verifier.client = newProviderHTTPClient()
	return verifier, nil
}

var opaqueOAuthToken = regexp.MustCompile(`^[A-Za-z0-9_~+/-]+=*$`)

// Verify checks the configured token format and obtains fresh issuer evidence.
func (v *OAuthTokenVerifier) Verify(ctx context.Context, raw string) (OAuthProof, error) {
	if ctx == nil {
		return OAuthProof{}, contract.ErrInvalidArgument
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	if err := contract.CheckCancellation(ctx); err != nil {
		return OAuthProof{}, err
	}
	if len(raw) > 16384 {
		return OAuthProof{}, contract.ErrUnauthenticated
	}
	var signed OAuthProof
	var signedScopes bool
	if v.jwt != nil {
		var err error
		signed, signedScopes, err = v.verifyJWT(ctx, raw)
		if err != nil {
			return OAuthProof{}, err
		}
	} else if !opaqueOAuthToken.MatchString(raw) {
		return OAuthProof{}, contract.ErrUnauthenticated
	}

	live, err := v.introspect(ctx, raw)
	if err != nil {
		return OAuthProof{}, err
	}
	if v.jwt != nil {
		if live.Subject != signed.Subject || live.ClientID != signed.ClientID || live.ExpiresAt > signed.ExpiresAt ||
			(live.TokenID != "" && live.TokenID != signed.TokenID) {
			return OAuthProof{}, contract.ErrUnauthenticated
		}
		if signedScopes {
			for _, scope := range live.GrantedScopes {
				if _, found := slices.BinarySearch(signed.GrantedScopes, scope); !found {
					return OAuthProof{}, contract.ErrUnauthenticated
				}
			}
		}
		live.TokenID = signed.TokenID
	}
	if err := contract.CheckCancellation(ctx); err != nil {
		return OAuthProof{}, err
	}
	return live, nil
}

func (v *OAuthTokenVerifier) verifyJWT(ctx context.Context, raw string) (OAuthProof, bool, error) {
	if !compact.MatchString(raw) {
		return OAuthProof{}, false, contract.ErrUnauthenticated
	}
	parts := strings.Split(raw, ".")
	if _, err := base64.RawURLEncoding.Strict().DecodeString(parts[2]); err != nil {
		return OAuthProof{}, false, contract.ErrUnauthenticated
	}
	header, err := readOAuthSegment(parts[0])
	typ, _ := header["typ"].(string)
	if err != nil || (!strings.EqualFold(typ, "at+jwt") && !strings.EqualFold(typ, "application/at+jwt")) {
		return OAuthProof{}, false, contract.ErrUnauthenticated
	}
	claims, err := readOAuthSegment(parts[1])
	clientID, validClient := oauthIdentifier(claims["client_id"])
	tokenID, validToken := oauthIdentifier(claims["jti"])
	validAudience, matches := oauthAudience(claims["aud"], v.config.Resource)
	if err != nil || !validClient || !validToken || !validAudience || !matches || !oauthAccessClaims(claims, clientID) {
		return OAuthProof{}, false, contract.ErrUnauthenticated
	}
	scopes, err := contract.GrantedScopes(claims)
	if err != nil {
		return OAuthProof{}, false, contract.ErrUnauthenticated
	}
	verified, err := v.jwt.Verify(ctx, raw)
	if err != nil {
		return OAuthProof{}, false, err
	}
	_, scopesPresent := claims["scope"]
	return OAuthProof{Subject: verified.Subject(), ClientID: clientID, TokenID: tokenID, GrantedScopes: scopes, ExpiresAt: verified.ExpiresAt()}, scopesPresent, nil
}

func readOAuthSegment(value string) (map[string]any, error) {
	raw, err := base64.RawURLEncoding.Strict().DecodeString(value)
	if err != nil {
		return nil, contract.ErrUnauthenticated
	}
	return contract.DecodeCollectionJSON(raw)
}

func (v *OAuthTokenVerifier) introspect(ctx context.Context, raw string) (OAuthProof, error) {
	secret, err := boundedCall(ctx, func() (string, error) { return v.config.ClientSecret(ctx) }, false)
	if cancellation := contract.CheckCancellation(ctx); cancellation != nil {
		return OAuthProof{}, cancellation
	}
	if err != nil || len(secret) == 0 || len(secret) > 4096 {
		return OAuthProof{}, contract.ErrUnavailable
	}
	form := url.Values{"token": {raw}, "token_type_hint": {"access_token"}}
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, v.config.IntrospectionEndpoint, strings.NewReader(form.Encode()))
	if err != nil {
		return OAuthProof{}, contract.ErrUnavailable
	}
	request.GetBody = nil
	request.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	request.Header.Set("Accept", "application/json")
	request.SetBasicAuth(oauthFormEncode(v.config.ClientID), oauthFormEncode(secret))
	response, err := v.client.Do(request)
	if err != nil {
		if cancellation := contract.CheckCancellation(ctx); cancellation != nil {
			return OAuthProof{}, cancellation
		}
		return OAuthProof{}, contract.ErrUnavailable
	}
	defer response.Body.Close()
	if err := contract.CheckCancellation(ctx); err != nil {
		return OAuthProof{}, err
	}
	if response.StatusCode != http.StatusOK {
		return OAuthProof{}, contract.ErrUnavailable
	}
	const limit = 65536
	body, err := io.ReadAll(io.LimitReader(response.Body, limit+1))
	if cancellation := contract.CheckCancellation(ctx); cancellation != nil {
		return OAuthProof{}, cancellation
	}
	if err != nil || len(body) > limit {
		return OAuthProof{}, contract.ErrUnavailable
	}
	claims, err := contract.DecodeCollectionJSON(body)
	if err != nil {
		return OAuthProof{}, contract.ErrUnavailable
	}
	return v.liveProof(claims)
}

func oauthFormEncode(value string) string {
	return strings.NewReplacer("~", "%7E", "%2A", "*").Replace(url.QueryEscape(value))
}

func (v *OAuthTokenVerifier) liveProof(claims map[string]any) (OAuthProof, error) {
	active, ok := claims["active"].(bool)
	if !ok {
		return OAuthProof{}, contract.ErrUnavailable
	}
	if !active {
		return OAuthProof{}, contract.ErrUnauthenticated
	}
	issuer, validIssuer := claims["iss"].(string)
	subject, _ := claims["sub"].(string)
	_, identityErr := contract.EncodeIdentity(issuer, subject)
	clientID, validClient := oauthIdentifier(claims["client_id"])
	tokenType, validType := claims["token_type"].(string)
	validAudience, matched := oauthAudience(claims["aud"], v.config.Resource)
	exp, validExp := oauthTimestamp(claims["exp"])
	if !validIssuer || identityErr != nil || !validClient || !validAudience || !validType || !validExp || exp == 0 {
		return OAuthProof{}, contract.ErrUnavailable
	}
	now := v.now().Unix()
	if issuer != v.config.Issuer || !matched || !strings.EqualFold(tokenType, "Bearer") || exp <= now || !oauthAccessClaims(claims, clientID) {
		return OAuthProof{}, contract.ErrUnauthenticated
	}
	for _, name := range []string{"iat", "nbf"} {
		if claim, present := claims[name]; present {
			value, valid := oauthTimestamp(claim)
			if !valid {
				return OAuthProof{}, contract.ErrUnavailable
			}
			if value > now {
				return OAuthProof{}, contract.ErrUnauthenticated
			}
		}
	}
	var tokenID string
	if claim, present := claims["jti"]; present {
		var valid bool
		tokenID, valid = oauthIdentifier(claim)
		if !valid {
			return OAuthProof{}, contract.ErrUnavailable
		}
	}
	scopes, err := contract.GrantedScopes(claims)
	if err != nil {
		return OAuthProof{}, err
	}
	return OAuthProof{Subject: subject, ClientID: clientID, TokenID: tokenID, GrantedScopes: scopes, ExpiresAt: exp * 1000}, nil
}

func oauthTimestamp(value any) (int64, bool) {
	seconds, ok := value.(int64)
	return seconds, ok && seconds >= 0 && seconds <= 9007199254740
}

func oauthIdentifier(value any) (string, bool) {
	id, ok := value.(string)
	if !ok || len(id) == 0 || len(id) > 512 {
		return "", false
	}
	for i := range len(id) {
		if id[i] < 0x21 || id[i] > 0x7e {
			return "", false
		}
	}
	return id, true
}

func oauthAudience(value any, resource string) (valid, matches bool) {
	switch aud := value.(type) {
	case string:
		return true, aud == resource
	case []any:
		for _, entry := range aud {
			if _, ok := entry.(string); !ok {
				return false, false
			}
		}
		return true, len(aud) == 1 && aud[0] == resource
	default:
		return false, false
	}
}

func oauthAccessClaims(claims map[string]any, clientID string) bool {
	for _, name := range []string{"nonce", "cnf", "act", "authorization_details"} {
		if _, present := claims[name]; present {
			return false
		}
	}
	if use, present := claims["token_use"]; present && use != "access" && use != "access_token" {
		return false
	}
	azp, present := claims["azp"]
	return !present || azp == clientID
}
