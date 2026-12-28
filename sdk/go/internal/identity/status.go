package identity

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
	"io"
	"math"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

type Identity struct{ Issuer, Subject string }
type Negative struct {
	Identity
	Context, TokenDigest, Reason string
}
type Gate struct {
	Check      func(context.Context, Identity) (bool, error)
	Invalidate func(context.Context, Negative) error
}
type StatusConfig struct {
	Config
	ProductID, Environment, PolicyVersion, ClientID string
	FreshnessMs                                     *int64
}
type SessionCheck func(ctx context.Context, workspaceID string, authorized bool) error

type Principal struct {
	oauth                        *OAuthBinding
	authenticatedAt              int64
	execution                    *ExecutionIdentity
	sessionCheck                 SessionCheck
	identity                     Identity
	product, environment, policy string
	validatedAt, expiresAt       int64
	owner                        *IdentityVerifier
	enterprise                   *contract.EnterpriseEvidence
	kind                         string
	clientID                     string
	grantedScopes                []string
}

// BindSession keeps live authorization state separate from cached identity evidence.
func (v *IdentityVerifier) BindSession(p *Principal, check SessionCheck, authenticatedAt int64) (*Principal, error) {
	if !v.Owns(p) || p.execution != nil || p.kind != "human" || p.clientID == "" || check == nil {
		return nil, contract.ErrUnauthenticated
	}
	copy := *p
	copy.sessionCheck = check
	copy.authenticatedAt = authenticatedAt
	return &copy, nil
}
func SessionAuthenticationTime(p *Principal) int64 {
	if IsSessionBound(p) && p.execution == nil {
		return p.authenticatedAt
	}
	return 0
}
func IsSessionBound(p *Principal) bool { return p != nil && p.sessionCheck != nil }

// WithEnterpriseEvidence creates a session-local copy without modifying the cached bearer principal.
func WithEnterpriseEvidence(p *Principal, evidence contract.EnterpriseEvidence) *Principal {
	copy := *p
	copy.enterprise = &evidence
	return &copy
}
func EnterpriseEvidence(p *Principal) *contract.EnterpriseEvidence {
	if p.enterprise == nil {
		return nil
	}
	copy := *p.enterprise
	return &copy
}

func (p *Principal) Identity() Identity { return p.identity }
func (p *Principal) Scope() (product, environment, policy string) {
	return p.product, p.environment, p.policy
}

// ClientID is set only when the signed and live client evidence agree.
// GrantedScopes returns a copy of the scopes evidenced by this bound access token.
func (p *Principal) GrantedScopes() []string { return slices.Clone(p.grantedScopes) }
func (p *Principal) ClientID() string        { return p.clientID }
func (p *Principal) Kind() string            { return p.kind }
func (p *Principal) ValidatedAt() int64      { return p.validatedAt }
func (p *Principal) ExpiresAt() int64        { return p.expiresAt }

type cacheEntry struct {
	principal *Principal
	identity  string
	digest    string
	until     int64
}
type statusObservation struct{ identity, digest, reason string }
type IdentityVerifier struct {
	config    StatusConfig
	tokens    *TokenVerifier
	secret    func(context.Context) (string, error)
	gate      Gate
	now       func() time.Time
	freshness int64
	mu        sync.Mutex
	cache     map[string]cacheEntry
	inflight  map[*statusObservation]struct{}
}

var configToken = regexp.MustCompile(`^[A-Za-z0-9_-]{1,128}$`)

var statusContext = regexp.MustCompile(`^[A-Za-z0-9:_-]{1,256}$`)

func NewIdentityVerifier(config StatusConfig, secret func(context.Context) (string, error), gate Gate, now func() time.Time) (*IdentityVerifier, error) {
	if !contract.ValidClientID(config.ClientID) {
		return nil, contract.ErrInvalidArgument
	}
	for _, v := range []string{config.ProductID, config.Environment, config.PolicyVersion} {
		if !configToken.MatchString(v) {
			return nil, contract.ErrInvalidArgument
		}
	}
	if secret == nil || gate.Check == nil || gate.Invalidate == nil {
		return nil, contract.ErrInvalidArgument
	}
	freshness := int64(60000)
	if config.FreshnessMs != nil {
		freshness = *config.FreshnessMs
	}
	if freshness < 0 || freshness > 60000 {
		return nil, contract.ErrInvalidArgument
	}
	config.FreshnessMs = nil
	if now == nil {
		now = time.Now
	}
	tokens, err := NewTokenVerifier(config.Config, now)
	if err != nil {
		return nil, err
	}
	return &IdentityVerifier{config: config, tokens: tokens, secret: secret, gate: gate, now: now, freshness: freshness, cache: map[string]cacheEntry{}, inflight: map[*statusObservation]struct{}{}}, nil
}
func (v *IdentityVerifier) Owns(p *Principal) bool { return p != nil && p.owner == v }

// CheckCurrent rechecks the durable deny gate and freshness of a verifier-owned
// principal immediately before a privileged action.
func (v *IdentityVerifier) CheckCurrent(ctx context.Context, p *Principal) error {
	return v.CheckScope(ctx, p, "", false)
}

func (v *IdentityVerifier) CheckScope(ctx context.Context, p *Principal, workspaceID string, authorized bool) error {
	if ctx == nil || !v.Owns(p) {
		return contract.ErrInvalidArgument
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	if e := contract.CheckCancellation(ctx); e != nil {
		return e
	}
	denied, e := boundedCall(ctx, func() (bool, error) { return v.gate.Check(ctx, p.identity) }, false)
	if e != nil {
		return e
	}
	if err := v.checkTime(p, denied); err != nil {
		return err
	}
	if p.sessionCheck != nil {
		if _, err := boundedCall(ctx, func() (bool, error) { return false, p.sessionCheck(ctx, workspaceID, authorized) }, false); err != nil {
			return err
		}
	}
	if e = contract.CheckCancellation(ctx); e != nil {
		return e
	}
	return v.checkTime(p, false)
}

func (v *IdentityVerifier) checkTime(p *Principal, denied bool) error {
	now := v.now().UnixMilli()
	if denied || now >= p.expiresAt {
		return contract.ErrUnauthenticated
	}
	window := v.freshness
	if window == 0 {
		window = 5000
	}
	if now < p.validatedAt || now-p.validatedAt >= window {
		return contract.ErrUnavailable
	}
	return nil
}

func boundedCall[T any](ctx context.Context, action func() (T, error), mutation bool) (T, error) {
	var zero T
	if err := contract.CheckCancellation(ctx); err != nil {
		return zero, err
	}
	type result struct {
		value T
		err   error
	}
	done := make(chan result, 1)
	go func() { value, err := action(); done <- result{value, err} }()
	select {
	case <-ctx.Done():
		if mutation {
			return zero, contract.ErrOutcomeUnknown
		}
		return zero, contract.CheckCancellation(ctx)
	case r := <-done:
		if r.err != nil {
			var known *contract.Error
			if errors.As(r.err, &known) {
				return zero, known
			}
			if e := contract.CheckCancellation(ctx); e != nil {
				if mutation {
					return zero, contract.ErrOutcomeUnknown
				}
				return zero, e
			}
			return zero, contract.ErrUnavailable
		}
		return r.value, nil
	}
}
func (v *IdentityVerifier) request(ctx context.Context, path, method string, headers http.Header, body string) (int, map[string]any, error) {
	request, err := http.NewRequestWithContext(ctx, method, strings.TrimSuffix(v.config.Issuer, "/")+path, strings.NewReader(body))
	if err != nil {
		return 0, nil, contract.ErrUnavailable
	}
	request.Header = headers
	response, err := v.tokens.client.Do(request)
	if err != nil {
		if e := contract.CheckCancellation(ctx); e != nil {
			return 0, nil, e
		}
		return 0, nil, contract.ErrUnavailable
	}
	defer response.Body.Close()
	if response.StatusCode != 200 {
		return response.StatusCode, nil, nil
	}
	raw, err := io.ReadAll(io.LimitReader(response.Body, 65537))
	if err != nil {
		if e := contract.CheckCancellation(ctx); e != nil {
			return 0, nil, e
		}
		return 0, nil, contract.ErrUnavailable
	}
	if len(raw) > 65536 || !validSubjectJSON(raw) {
		return 0, nil, contract.ErrUnavailable
	}
	decoder := json.NewDecoder(strings.NewReader(string(raw)))
	decoder.UseNumber()
	var data map[string]any
	if decoder.Decode(&data) != nil || data == nil {
		return 0, nil, contract.ErrUnavailable
	}
	var extra any
	if decoder.Decode(&extra) != io.EOF {
		return 0, nil, contract.ErrUnavailable
	}
	return 200, data, nil
}
func (v *IdentityVerifier) Verify(ctx context.Context, raw, contextKey string) (*Principal, error) {
	return v.verify(ctx, raw, contextKey, false, "")
}

func (v *IdentityVerifier) VerifyMembershipOperator(ctx context.Context, raw string) (*Principal, error) {
	return v.verify(ctx, raw, "operator:membership_import", true, "")
}

// VerifyClient requires fresh client evidence, including on a previously seen JWT.
func (v *IdentityVerifier) VerifyClient(ctx context.Context, raw, clientID string) (*Principal, error) {
	if ctx == nil || !contract.ValidClientID(clientID) {
		return nil, contract.ErrInvalidArgument
	}
	return v.verify(ctx, raw, "bearer", false, clientID)
}

func (v *IdentityVerifier) verify(ctx context.Context, raw, contextKey string, operator bool, expectedClient string) (*Principal, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	if err := contract.CheckCancellation(ctx); err != nil {
		return nil, err
	}
	if !statusContext.MatchString(contextKey) {
		return nil, contract.ErrInvalidArgument
	}
	token, err := v.tokens.Verify(ctx, raw)
	if err != nil {
		return nil, err
	}
	if expectedClient != "" && token.clientID != expectedClient {
		return nil, contract.ErrUnauthenticated
	}
	identity := Identity{token.Issuer(), token.Subject()}
	encoded, _ := contract.EncodeIdentity(identity.Issuer, identity.Subject)
	digestBytes := sha256.Sum256([]byte(raw))
	digest := hex.EncodeToString(digestBytes[:])
	keyBytes, _ := json.Marshal([]string{v.config.ProductID, v.config.Environment, v.config.PolicyVersion, encoded, digest, contextKey, strconv.FormatBool(operator)})
	hash := sha256.Sum256(keyBytes)
	key := hex.EncodeToString(hash[:])
	denied, err := boundedCall(ctx, func() (bool, error) { return v.gate.Check(ctx, identity) }, false)
	if err != nil {
		return nil, err
	}
	if denied {
		return nil, contract.ErrUnauthenticated
	}
	v.mu.Lock()
	cached, ok := v.cache[key]
	if expectedClient == "" && ok && v.now().UnixMilli() >= cached.principal.validatedAt && v.now().UnixMilli() < cached.until {
		v.mu.Unlock()
		if e := contract.CheckCancellation(ctx); e != nil {
			return nil, e
		}
		return cached.principal, nil
	}
	delete(v.cache, key)
	observation := &statusObservation{identity: encoded, digest: digest}
	v.inflight[observation] = struct{}{}
	defer func() { v.mu.Lock(); delete(v.inflight, observation); v.mu.Unlock() }()
	v.mu.Unlock()
	started := v.now().UnixMilli()
	deny := func(reason string) (*Principal, error) {
		v.mu.Lock()
		for active := range v.inflight {
			if active.digest == digest || (reason != "token_inactive" && active.identity == encoded) {
				active.reason = reason
			}
		}
		for k, entry := range v.cache {
			if entry.digest == digest || (reason != "token_inactive" && entry.identity == encoded) {
				delete(v.cache, k)
			}
		}
		v.mu.Unlock()
		_, e := boundedCall(ctx, func() (bool, error) {
			return true, v.gate.Invalidate(ctx, Negative{identity, contextKey, digest, reason})
		}, true)
		if e != nil {
			return nil, e
		}
		return nil, contract.ErrUnauthenticated
	}
	secret, err := boundedCall(ctx, func() (string, error) { return v.secret(ctx) }, false)
	if err != nil {
		return nil, err
	}
	if len(secret) == 0 || len(secret) > 4096 {
		return nil, contract.ErrUnavailable
	}
	basic := base64.StdEncoding.EncodeToString([]byte(url.QueryEscape(v.config.ClientID) + ":" + url.QueryEscape(secret)))
	status, data, err := v.request(ctx, "/oauth/v2/introspect", "POST", http.Header{"Content-Type": {"application/x-www-form-urlencoded"}, "Authorization": {"Basic " + basic}}, url.Values{"token": {raw}, "token_type_hint": {"access_token"}}.Encode())
	if err != nil {
		return nil, err
	}
	active, ok := data["active"].(bool)
	if status != 200 || !ok {
		return nil, contract.ErrUnavailable
	}
	if !active {
		return deny("token_inactive")
	}
	if expectedClient != "" && data["client_id"] != expectedClient {
		return nil, contract.ErrUnauthenticated
	}
	audOK := false
	switch aud := data["aud"].(type) {
	case string:
		audOK = aud == v.config.Audience
	case []any:
		for _, entry := range aud {
			a, ok := entry.(string)
			if !ok {
				return nil, contract.ErrUnavailable
			}
			audOK = audOK || a == v.config.Audience
		}
	}
	exp, ok := data["exp"].(json.Number)
	if !ok {
		return nil, contract.ErrUnavailable
	}
	seconds, e := exp.Float64()
	if e != nil || math.Trunc(seconds) != seconds || seconds < 0 || seconds > 9007199254740 || data["iss"] != identity.Issuer || data["sub"] != identity.Subject || !audOK {
		return nil, contract.ErrUnavailable
	}
	expires := int64(seconds) * 1000
	if expires > token.ExpiresAt() {
		return nil, contract.ErrUnavailable
	}
	if expires <= v.now().UnixMilli() {
		return deny("token_inactive")
	}
	status, data, err = v.request(ctx, "/v2/users/"+url.PathEscape(identity.Subject), "GET", http.Header{"Authorization": {"Bearer " + raw}}, "")
	if err != nil {
		return nil, err
	}
	if status == 401 || status == 404 {
		return deny("token_inactive")
	}
	if status != 200 {
		return nil, contract.ErrUnavailable
	}
	user, ok := data["user"].(map[string]any)
	if !ok || user["userId"] != identity.Subject {
		return nil, contract.ErrUnavailable
	}
	human, _ := user["human"].(map[string]any)
	machine, _ := user["machine"].(map[string]any)
	_, hasHuman := user["human"]
	_, hasMachine := user["machine"]
	if strings.HasPrefix(identity.Subject, "heimdall_agent_") {
		return deny("token_inactive")
	}
	kind := "human"
	if operator && machine != nil && !hasHuman {
		kind = "machine"
	} else if human == nil || hasMachine {
		return deny("token_inactive")
	}
	if user["state"] == "USER_STATE_DELETED" {
		return deny("identity_deleted")
	}
	if user["state"] == "USER_STATE_INACTIVE" || user["state"] == "USER_STATE_LOCKED" {
		return deny("identity_inactive")
	}
	if user["state"] != "USER_STATE_ACTIVE" {
		return nil, contract.ErrUnavailable
	}
	denied, err = boundedCall(ctx, func() (bool, error) { return v.gate.Check(ctx, identity) }, false)
	if err != nil {
		return nil, err
	}
	if denied {
		return nil, contract.ErrUnauthenticated
	}
	if e := contract.CheckCancellation(ctx); e != nil {
		return nil, e
	}
	if v.now().UnixMilli() < started {
		return nil, contract.ErrUnavailable
	}
	if v.now().UnixMilli() >= expires {
		return deny("token_inactive")
	}
	v.mu.Lock()
	reason := observation.reason
	v.mu.Unlock()
	if reason != "" {
		return deny(reason)
	}
	var grantedScopes []string
	if expectedClient != "" {
		grantedScopes, err = contract.GrantedScopes(data)
		if err != nil {
			return nil, err
		}
	}
	principal := &Principal{grantedScopes: grantedScopes, identity: identity, product: v.config.ProductID, environment: v.config.Environment, policy: v.config.PolicyVersion, validatedAt: started, expiresAt: expires, owner: v, kind: kind, clientID: expectedClient}
	until := min(started+v.freshness, expires)
	v.mu.Lock()
	if expectedClient == "" && observation.reason == "" && v.now().UnixMilli() < until {
		if len(v.cache) >= 1024 {
			for existing := range v.cache {
				delete(v.cache, existing)
				break
			}
		}
		v.cache[key] = cacheEntry{principal, encoded, digest, until}
	}
	reason = observation.reason
	v.mu.Unlock()
	if reason != "" {
		return deny(reason)
	}
	return principal, nil
}
