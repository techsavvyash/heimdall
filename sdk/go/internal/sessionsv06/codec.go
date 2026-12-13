package sessionsv06

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/techsavvyash/heimdall/sdk/go/internal/binding"
	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

var familyIDPattern = regexp.MustCompile(`^[0-9a-f]{32}$`)

func digest(value string) string {
	sum := sha256.Sum256([]byte(value))
	return hex.EncodeToString(sum[:])
}

func subjectPrincipal(scope Deployment, subject string) (string, error) {
	if strings.ContainsRune(subject, 0) {
		return "", contract.ErrInvalidArgument
	}
	return contract.EncodeIdentity(scope.Issuer, subject)
}

func validLabel(label string) bool {
	return len(label) <= 256 && utf8.ValidString(label) && !strings.ContainsFunc(label, func(r rune) bool {
		return r < 32 || r == 127
	})
}

func token(s string) bool {
	return len(s) > 0 && len(s) <= 16384 && !strings.ContainsFunc(s, func(r rune) bool {
		return r < 0x21 || r > 0x7e
	})
}

func validTokens(t ProviderTokens) bool {
	return token(t.AccessToken) && (t.RefreshToken == "" || token(t.RefreshToken))
}

func enterprisePayload(e *contract.EnterpriseEvidence) map[string]any {
	if e == nil {
		return nil
	}
	return map[string]any{
		"schemaVersion": float64(1), "productId": e.ProductID, "environment": e.Environment,
		"issuer": e.Issuer, "subject": e.Subject, "clientId": e.ClientID, "tenantId": e.TenantID,
		"organizationId": e.OrganizationID, "policyVersion": e.PolicyVersion, "providerId": e.ProviderID,
		"protocol": e.Protocol, "upstreamSubject": e.UpstreamSubject, "providerSessionId": e.ProviderSessionID,
		"authTime": float64(e.AuthTime), "verifiedAt": float64(e.VerifiedAt),
	}
}

func validateEnterprise(scope binding.Scope, subject, workspaceID string, value *contract.EnterpriseEvidence) error {
	if value == nil {
		return nil
	}
	if _, err := contract.ReadEnterpriseEvidence(enterprisePayload(value)); err != nil {
		return err
	}
	if value.ProductID != scope.ProductID || value.Environment != scope.Environment ||
		value.Issuer != scope.Issuer || value.ClientID != scope.ClientID ||
		value.Subject != subject || value.TenantID != workspaceID || !millis(value.AuthTime) ||
		value.VerifiedAt > time.Now().UnixMilli() || value.AuthTime != value.VerifiedAt/1000*1000 {
		return contract.ErrUnauthenticated
	}
	return nil
}

type storedTokens struct {
	ProviderSessionID  string `json:"providerSessionId,omitempty"`
	ProviderVerifiedAt int64  `json:"providerVerifiedAt,omitempty"`
	ProviderTokens
	SchemaVersion      int            `json:"schemaVersion"`
	ProviderSubject    string         `json:"providerSubject"`
	EnterpriseEvidence map[string]any `json:"enterpriseEvidence,omitempty"`
}

func encryptionScope(scope Deployment, domain string, parts ...any) contract.RecordScope {
	values := append([]any{domain, scope.Issuer, scope.Audience}, parts...)
	var encoded bytes.Buffer
	encoder := json.NewEncoder(&encoded)
	encoder.SetEscapeHTML(false)
	_ = encoder.Encode(values) // Only string and integer fields.
	return contract.RecordScope{
		ProductID: scope.ProductID, Environment: scope.Environment, Kind: "session",
		RecordKey: digest(strings.TrimSuffix(encoded.String(), "\n")),
	}
}

func deploymentFor(scope binding.Scope) Deployment {
	return Deployment{ProductID: scope.ProductID, Environment: scope.Environment, Issuer: scope.Issuer, Audience: scope.Audience}
}

func familyScope(scope binding.Scope, id string, revision int64) contract.RecordScope {
	return encryptionScope(deploymentFor(scope), "heimdall.session-tokens.v1", scope.ClientID, id, revision)
}

func sealTokens(cipher *contract.RecordCipher, scope binding.Scope, id string, revision int64, t storedTokens) (string, error) {
	if !familyIDPattern.MatchString(id) || !millis(revision) {
		return "", contract.ErrUnavailable
	}
	t.SchemaVersion = 1
	encoded, err := json.Marshal(t)
	if err != nil {
		return "", contract.ErrUnavailable
	}
	return cipher.Seal(familyScope(scope, id, revision), encoded)
}

func openTokens(cipher *contract.RecordCipher, scope binding.Scope, family binding.Family, response []byte) (storedTokens, error) {
	var record struct {
		Envelope string `json:"envelope"`
	}
	var stored storedTokens
	if json.Unmarshal(response, &record) != nil || record.Envelope == "" {
		return stored, contract.ErrUnavailable
	}
	plain, err := cipher.Open(familyScope(scope, family.FamilyID, family.Revision), record.Envelope)
	if err != nil || !utf8.Valid(plain) || json.Unmarshal(plain, &stored) != nil ||
		stored.SchemaVersion != 1 || !validTokens(stored.ProviderTokens) {
		return storedTokens{}, contract.ErrUnavailable
	}
	principal, err := subjectPrincipal(deploymentFor(scope), stored.ProviderSubject)
	if err != nil || family.Kind == binding.HumanFamily && principal != family.Principal {
		return storedTokens{}, contract.ErrUnavailable
	}
	return stored, nil
}

type position struct {
	At    int64  `json:"at"`
	ID    string `json:"id"`
	Until int64  `json:"until"`
}

func sealCursor(cipher *contract.RecordCipher, scope Deployment, actor, subject string, at int64, id string) (string, error) {
	data, err := json.Marshal(position{At: at, ID: id, Until: time.Now().UnixMilli() + 300000})
	if err != nil {
		return "", contract.ErrUnavailable
	}
	return cipher.Seal(encryptionScope(scope, "heimdall.session-page.v1", actor, subject), data)
}

func openCursor(cipher *contract.RecordCipher, scope Deployment, actor, subject, cursor string) (position, error) {
	var p position
	if cursor == "" {
		return p, nil
	}
	data, err := cipher.Open(encryptionScope(scope, "heimdall.session-page.v1", actor, subject), cursor)
	if err != nil || !utf8.Valid(data) || json.Unmarshal(data, &p) != nil || !millis(p.At) ||
		!familyIDPattern.MatchString(p.ID) || !millis(p.Until) || p.Until <= time.Now().UnixMilli() {
		return position{}, contract.ErrInvalidArgument
	}
	return p, nil
}
