package agents

import (
	"bytes"
	"context"
	"encoding/base64"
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

type zitadelProvider struct {
	issuer   string
	options  ZitadelOptions
	metadata identity.OIDCMetadata
	verifier *identity.TokenVerifier
	client   *http.Client
}

func visible(value string, max int) bool {
	if len(value) == 0 || len(value) > max {
		return false
	}
	for _, b := range []byte(value) {
		if b < 33 || b > 126 {
			return false
		}
	}
	return true
}

func newZitadelProvider(ctx context.Context, issuer string, options ZitadelOptions) (*zitadelProvider, error) {
	if options.TransportProfile == "" {
		options.TransportProfile = "production"
	}
	if contract.ValidateEndpoint(issuer, options.TransportProfile) != nil ||
		!identifier(options.Audience) || !identifier(options.OrganizationID) ||
		options.ManagementCredential == nil || !contract.ValidClientID(options.Introspection.ClientID) ||
		!visible(options.Introspection.ClientSecret, 4096) {
		return nil, contract.ErrInvalidArgument
	}
	endpoint, err := url.Parse(issuer)
	if err != nil || endpoint.Scheme+"://"+endpoint.Host != issuer ||
		(endpoint.Scheme == "https" && endpoint.Port() == "443") ||
		(endpoint.Scheme == "http" && endpoint.Port() == "80") {
		return nil, contract.ErrInvalidArgument
	}
	metadata, err := identity.DiscoverOIDC(ctx, issuer, options.TransportProfile)
	if err != nil {
		return nil, err
	}
	verifier, err := identity.NewTokenVerifier(identity.Config{
		Issuer: issuer, Audience: options.Audience, JWKSURI: metadata.JWKSURI, Profile: options.TransportProfile,
	}, nil)
	if err != nil {
		return nil, err
	}
	client := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	return &zitadelProvider{issuer: issuer, options: options, metadata: metadata, verifier: verifier, client: client}, nil
}

func (p *zitadelProvider) request(ctx context.Context, method, endpoint, bearer, kind string, input io.Reader, output any, statuses ...int) (int, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	if err := contract.CheckCancellation(ctx); err != nil {
		return 0, err
	}
	req, err := http.NewRequestWithContext(ctx, method, endpoint, input)
	if err != nil {
		return 0, contract.ErrUnavailable
	}
	req.Header.Set("Accept", "application/json")
	if bearer != "" {
		req.Header.Set("Authorization", bearer)
	}
	if kind != "" {
		req.Header.Set("Content-Type", kind)
	}
	resp, err := p.client.Do(req)
	if err != nil {
		if canceled := contract.CheckCancellation(ctx); canceled != nil {
			return 0, canceled
		}
		return 0, contract.ErrUnavailable
	}
	defer resp.Body.Close()
	if !slices.Contains(statuses, resp.StatusCode) {
		return resp.StatusCode, contract.ErrUnavailable
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 65537))
	if canceled := contract.CheckCancellation(ctx); canceled != nil {
		return resp.StatusCode, canceled
	}
	if err != nil || len(raw) > 65536 || !contract.ValidJSONUnicode(raw) ||
		!bytes.HasPrefix(bytes.TrimSpace(raw), []byte("{")) || json.Unmarshal(raw, output) != nil {
		return resp.StatusCode, contract.ErrUnavailable
	}
	return resp.StatusCode, nil
}

func (p *zitadelProvider) management(
	ctx context.Context, path string, input any, output any, statuses ...int,
) (int, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	if err := contract.CheckCancellation(ctx); err != nil {
		return 0, err
	}
	bearer, err := p.options.ManagementCredential(ctx)
	if canceled := contract.CheckCancellation(ctx); canceled != nil {
		return 0, canceled
	}
	if err != nil || !visible(bearer, 16384) {
		return 0, contract.ErrUnavailable
	}
	method := http.MethodGet
	kind := ""
	var body io.Reader
	if input != nil {
		encoded, err := json.Marshal(input)
		if err != nil {
			return 0, contract.ErrUnavailable
		}
		method = http.MethodPost
		kind = "application/json"
		body = bytes.NewReader(encoded)
	}
	return p.request(ctx, method, p.issuer+path, "Bearer "+bearer, kind, body, output, statuses...)
}

type machineState string

const (
	machineActive   machineState = "active"
	machineDisabled machineState = "disabled"
	machineMissing  machineState = "missing"
)

func (p *zitadelProvider) machineState(ctx context.Context, subject string) (machineState, bool, error) {
	var result struct {
		Code int `json:"code"`
		User struct {
			UserID, State string
			Details       struct{ ResourceOwner string }
			Human         json.RawMessage
			Machine       *struct {
				AccessTokenType string
				HasSecret       json.RawMessage
			}
		}
	}
	status, err := p.management(ctx, "/v2/users/"+subject, nil, &result, 200, 404)
	if err != nil {
		return "", false, err
	}
	if status == 404 && result.Code == 5 {
		return machineMissing, false, nil
	}
	user := result.User
	if user.UserID != subject || user.Details.ResourceOwner != p.options.OrganizationID ||
		user.Human != nil || user.Machine == nil {
		return "", false, contract.ErrUnauthenticated
	}
	switch user.State {
	case "USER_STATE_ACTIVE":
		assertionOnly := user.Machine.AccessTokenType == "ACCESS_TOKEN_TYPE_JWT" &&
			(user.Machine.HasSecret == nil || string(user.Machine.HasSecret) == "false")
		return machineActive, assertionOnly, nil
	case "USER_STATE_INACTIVE", "USER_STATE_DELETED":
		return machineDisabled, false, nil
	default:
		return "", false, contract.ErrUnauthenticated
	}
}

func (p *zitadelProvider) checkRegistration(ctx context.Context, subject, keyID string) (int64, error) {
	state, assertionOnly, err := p.machineState(ctx, subject)
	if err != nil {
		return 0, err
	}
	if state != machineActive || !assertionOnly {
		return 0, contract.ErrUnauthenticated
	}
	var response struct {
		Pagination struct{ TotalResult json.RawMessage }
		Result     []struct {
			ID, UserID, OrganizationID string
			ExpirationDate             json.RawMessage
		}
	}
	_, err = p.management(ctx, "/v2/users/keys/search", fields{
		"pagination": fields{"limit": 2},
		"filters":    []fields{{"userIdFilter": fields{"id": subject}}},
	}, &response, 200)
	if err != nil {
		return 0, err
	}
	total := string(response.Pagination.TotalResult)
	if (total != `"1"` && total != "1") || len(response.Result) != 1 {
		return 0, contract.ErrUnauthenticated
	}
	key := response.Result[0]
	if key.ID != keyID || key.UserID != subject || key.OrganizationID != p.options.OrganizationID {
		return 0, contract.ErrUnauthenticated
	}
	if key.ExpirationDate == nil && !p.options.RequireKeyExpiry {
		return 0, nil
	}
	expiration, err := time.Parse(time.RFC3339Nano, claimText(key.ExpirationDate))
	if err != nil || !expiration.After(time.Now()) {
		return 0, contract.ErrUnauthenticated
	}
	return expiration.UnixMilli(), nil
}

func (p *zitadelProvider) exchange(ctx context.Context, signed string, proof assertionProof) (binding.Evidence, error) {
	var exchange struct {
		AccessToken  string          `json:"access_token"`
		TokenType    string          `json:"token_type"`
		RefreshToken json.RawMessage `json:"refresh_token"`
	}
	request := url.Values{
		"grant_type": {"urn:ietf:params:oauth:grant-type:jwt-bearer"},
		"assertion":  {signed},
		"scope":      {"openid urn:zitadel:iam:org:project:id:" + p.options.Audience + ":aud"},
	}
	status, err := p.request(ctx, http.MethodPost, p.metadata.TokenEndpoint, "",
		"application/x-www-form-urlencoded", strings.NewReader(request.Encode()), &exchange, 200, 400, 401)
	if err != nil {
		return binding.Evidence{}, err
	}
	if status != 200 || !visible(exchange.AccessToken, 16384) ||
		exchange.RefreshToken != nil || !strings.EqualFold(exchange.TokenType, "bearer") {
		return binding.Evidence{}, contract.ErrUnauthenticated
	}
	token, err := p.verifier.Verify(ctx, exchange.AccessToken)
	if err != nil {
		return binding.Evidence{}, err
	}
	if token.Subject() != proof.Subject {
		return binding.Evidence{}, contract.ErrUnauthenticated
	}
	claims, err := assertionFields(strings.Split(exchange.AccessToken, ".")[1])
	if err != nil {
		return binding.Evidence{}, err
	}
	tokenAudiences := readAudiences(claims["aud"])
	if !slices.Contains(tokenAudiences, p.options.Audience) {
		return binding.Evidence{}, contract.ErrUnauthenticated
	}
	client := p.options.Introspection
	basic := base64.StdEncoding.EncodeToString([]byte(url.QueryEscape(client.ClientID) + ":" + url.QueryEscape(client.ClientSecret)))
	var inspection struct {
		Active   bool
		Iss, Sub string
		Exp      json.RawMessage
		Aud      json.RawMessage
	}
	form := url.Values{"token": {exchange.AccessToken}}
	_, err = p.request(ctx, http.MethodPost, p.metadata.IntrospectionEndpoint, "Basic "+basic,
		"application/x-www-form-urlencoded", strings.NewReader(form.Encode()), &inspection, 200)
	if err != nil {
		return binding.Evidence{}, err
	}
	exp, validExpiry := claimInteger(inspection.Exp)
	reported := readAudiences(inspection.Aud)
	if !inspection.Active || inspection.Iss != p.issuer || inspection.Sub != proof.Subject ||
		!validExpiry || exp != token.ExpiresAt()/1000 {
		return binding.Evidence{}, contract.ErrUnauthenticated
	}
	for _, audience := range tokenAudiences {
		if !slices.Contains(reported, audience) {
			return binding.Evidence{}, contract.ErrUnauthenticated
		}
	}
	return binding.Evidence{
		Kind: binding.MachineEvidence, Issuer: p.issuer, Subject: proof.Subject, Audience: tokenAudiences,
		ClientID: proof.Subject, Active: true, ExpiresAt: token.ExpiresAt(), Source: binding.MachineAssertion,
		ProofID: proof.ProofID, FlowDigest: proof.FlowDigest, KeyID: proof.KeyID,
	}, nil
}

func (p *zitadelProvider) isDisabled(ctx context.Context, subject string) (bool, error) {
	state, _, err := p.machineState(ctx, subject)
	return state == machineDisabled || state == machineMissing, err
}

func (p *zitadelProvider) deactivate(ctx context.Context, subject string) error {
	_, err := p.management(ctx, "/v2/users/"+subject+"/deactivate", fields{}, &fields{}, 200)
	return err
}
