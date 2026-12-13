package signin

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"net/url"
	"regexp"
	"slices"
	"sort"
	"strings"
	"unicode/utf8"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

const maxSafeMS = 9007199254740991

var (
	identifierPattern = regexp.MustCompile("^[A-Za-z0-9_-]+$")
	domainLabel       = regexp.MustCompile("^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$")
	rolePattern       = regexp.MustCompile("^[a-z][a-z0-9_]{0,63}$")
	verifierPattern   = regexp.MustCompile("^[A-Za-z0-9_.~-]{43,128}$")
	nativeRedirect    = regexp.MustCompile("^[a-z][a-z0-9-]*(\\.[a-z][a-z0-9-]*)+:/[A-Za-z0-9_/-]+$")
	loopbackRedirect  = regexp.MustCompile("^http://127\\.0\\.0\\.1:[1-9][0-9]{0,4}/")
)

func identifier(value string, max int) bool {
	return len(value) <= max && identifierPattern.MatchString(value)
}

func timestamp(value int64) bool { return value > 0 && value <= maxSafeMS }

func visible(value string, max int) bool {
	if value == "" || len(value) > max {
		return false
	}
	for i := range len(value) {
		if value[i] < 33 || value[i] > 126 {
			return false
		}
	}
	return true
}

func humanText(value string, max int) bool {
	return len(value) > 0 && len(value) <= max && utf8.ValidString(value) && !strings.ContainsRune(value, 0)
}

func digest(value []byte) string {
	h := sha256.Sum256(value)
	return hex.EncodeToString(h[:])
}

func digestJSON(value any) string {
	encoded, err := json.Marshal(value)
	if err != nil {
		panic("cannot encode a validated sign-in projection")
	}
	return digest(encoded)
}

func secret() string {
	var raw [32]byte
	_, _ = rand.Read(raw[:])
	return base64.RawURLEncoding.EncodeToString(raw[:])
}

func secretBytes(value string) []byte {
	if len(value) != 43 {
		return nil
	}
	raw, err := base64.RawURLEncoding.Strict().DecodeString(value)
	if err != nil || len(raw) != 32 {
		return nil
	}
	return raw
}

func pkce(verifier string) string {
	hash := sha256.Sum256([]byte(verifier))
	return base64.RawURLEncoding.EncodeToString(hash[:])
}

func validateClient(client ClientRegistration, allowLoopbackWeb bool) error {
	if !contract.ValidClientID(client.ClientID) || !visible(client.RedirectURI, 2048) {
		return contract.ErrInvalidArgument
	}
	if client.Profile == "browser" {
		if !visible(client.ClientSecret, 4096) {
			return contract.ErrInvalidArgument
		}
	} else if (client.Profile != "native" && client.Profile != "cli") || client.ClientSecret != "" {
		return contract.ErrInvalidArgument
	}
	if strings.HasPrefix(client.RedirectURI, "https://") {
		return contract.ValidateEndpoint(client.RedirectURI, "production")
	}
	if loopbackRedirect.MatchString(client.RedirectURI) && (client.Profile != "browser" || allowLoopbackWeb) {
		return contract.ValidateEndpoint(client.RedirectURI, "loopback")
	}
	if client.Profile == "native" && nativeRedirect.MatchString(client.RedirectURI) && !strings.Contains(client.RedirectURI, "//") {
		return nil
	}
	return contract.ErrInvalidArgument
}

func one(values url.Values, key string) string {
	if entries := values[key]; len(entries) == 1 {
		return entries[0]
	}
	return ""
}

func callback(raw, redirect, state, issuer string) (url.Values, error) {
	base, query, ok := strings.Cut(raw, "?")
	if !visible(raw, 16384) || !ok || base != redirect || strings.Contains(raw, "#") {
		return nil, contract.ErrUnauthenticated
	}
	params, err := url.ParseQuery(query)
	iss := params["iss"]
	if err != nil || one(params, "state") != state || params.Has("error") || len(iss) > 1 ||
		(len(iss) == 1 && iss[0] != issuer) {
		return nil, contract.ErrUnauthenticated
	}
	return params, nil
}

func validDomain(value string) bool {
	if len(value) > 253 || !strings.Contains(value, ".") {
		return false
	}
	for _, label := range strings.Split(value, ".") {
		if !domainLabel.MatchString(label) {
			return false
		}
	}
	return true
}

func emailDomain(value string) string {
	address, domain, ok := strings.Cut(value, "@")
	lower := strings.ToLower(domain)
	if ok && len(address) > 0 && len(address) <= 64 && visible(value, 254) && validDomain(lower) {
		return lower
	}
	return ""
}

func validRole(role string) bool { return role != "owner" && rolePattern.MatchString(role) }

func validRoles(roles []string) bool {
	if len(roles) == 0 || len(roles) > 128 {
		return false
	}
	seen := make(map[string]bool, len(roles))
	for _, role := range roles {
		if !validRole(role) || seen[role] {
			return false
		}
		seen[role] = true
	}
	return true
}

// NormalizePolicy freezes and validates the complete policy before and after an external admission claim.
func NormalizePolicy(p Policy, workspace string) (Policy, string, error) {
	return normalizePolicy(p, workspace)
}

func normalizePolicy(p Policy, workspace string) (Policy, string, error) {
	invalid := func() (Policy, string, error) { return Policy{}, "", contract.ErrUnavailable }
	if !identifier(p.Revision, 128) || len(p.Methods) > 2 ||
		(p.OrganizationID != "" && !identifier(p.OrganizationID, 128)) {
		return invalid()
	}
	p.Methods = append([]Method{}, p.Methods...)
	for _, m := range p.Methods {
		if m != Password && m != SSO {
			return invalid()
		}
	}
	if len(p.Methods) == 2 && p.Methods[0] == p.Methods[1] {
		return invalid()
	}
	slices.Sort(p.Methods)
	var ssoShape any
	if p.SSO != nil {
		sso := *p.SSO
		if workspace == "" || !identifier(sso.OrganizationID, 128) || !identifier(sso.ProviderID, 128) ||
			!identifier(sso.PolicyVersion, 128) || !timestamp(sso.MaxAgeMS) ||
			(sso.Protocol != "saml" && sso.Protocol != "oidc") ||
			(p.OrganizationID != "" && p.OrganizationID != sso.OrganizationID) {
			return invalid()
		}
		p.SSO = &sso
		p.OrganizationID = sso.OrganizationID
		ssoShape = []any{sso.OrganizationID, sso.ProviderID, sso.PolicyVersion, sso.Protocol, sso.MaxAgeMS}
	}
	e := p.Enrollment
	if e.Kind != "public" && workspace == "" {
		return invalid()
	}
	var enrollmentShape any
	switch e.Kind {
	case "public":
		if e.OrganizationID != "" || e.RuleID != "" || len(e.Roles) > 0 || len(e.Domains) > 0 {
			return invalid()
		}
	case "invitation-only":
		if e.OrganizationID != "" || e.RuleID != "" || len(e.Domains) > 0 || !validRoles(e.Roles) {
			return invalid()
		}
		e.Roles = slices.Clone(e.Roles)
		slices.Sort(e.Roles)
		enrollmentShape = e.Roles
	case "verified-domain":
		if e.OrganizationID != "" || e.RuleID != "" || len(e.Roles) > 0 || len(e.Domains) == 0 || len(e.Domains) > 128 {
			return invalid()
		}
		e.Domains = slices.Clone(e.Domains)
		sort.Slice(e.Domains, func(i, j int) bool { return e.Domains[i].Domain < e.Domains[j].Domain })
		rules, domains := map[string]bool{}, map[string]bool{}
		shape := make([][]any, 0, len(e.Domains))
		for _, d := range e.Domains {
			if !validDomain(d.Domain) || !timestamp(d.VerifiedUntil) || !validRole(d.Role) ||
				!identifier(d.RuleID, 128) || rules[d.RuleID] || domains[d.Domain] {
				return invalid()
			}
			rules[d.RuleID], domains[d.Domain] = true, true
			shape = append(shape, []any{d.Domain, d.VerifiedUntil, d.Role, d.RuleID})
		}
		enrollmentShape = shape
	case "scim-only":
		if len(e.Domains) > 0 || !identifier(e.OrganizationID, 128) || !identifier(e.RuleID, 128) ||
			!validRoles(e.Roles) || (p.OrganizationID != "" && p.OrganizationID != e.OrganizationID) {
			return invalid()
		}
		e.Roles = slices.Clone(e.Roles)
		slices.Sort(e.Roles)
		enrollmentShape = []any{e.OrganizationID, e.RuleID, e.Roles}
	default:
		return invalid()
	}
	p.Enrollment = e
	var organization any
	if p.OrganizationID != "" {
		organization = p.OrganizationID
	}
	return p, digestJSON([]any{p.Revision, p.Methods, p.AllowRegistration, p.AllowRecovery, organization, ssoShape, e.Kind, enrollmentShape}), nil
}
