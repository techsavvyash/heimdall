package agents

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"io"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

const maxSafe = 1<<53 - 1

var (
	idFormat      = regexp.MustCompile(`^[A-Za-z0-9_-]{1,128}$`)
	subjectFormat = regexp.MustCompile(`^heimdall_agent_[0-9a-f]{32}$`)
	sha256Format  = regexp.MustCompile(`^[0-9a-f]{64}$`)
)

func identifier(value string) bool     { return idFormat.MatchString(value) }
func logicalSubject(value string) bool { return subjectFormat.MatchString(value) }
func providerSubject(value string) bool {
	return identifier(value) && !strings.HasPrefix(value, "heimdall_agent_")
}

func digest(value string) string {
	sum := sha256.Sum256([]byte(value))
	return hex.EncodeToString(sum[:])
}

func compactPart(raw string) ([]byte, error) {
	b, err := base64.RawURLEncoding.Strict().DecodeString(raw)
	if err != nil || len(b) == 0 || base64.RawURLEncoding.EncodeToString(b) != raw {
		return nil, contract.ErrUnauthenticated
	}
	return b, nil
}

// Scan field names before ordinary decoding can collapse duplicate claims.
func assertionFields(part string) (map[string]json.RawMessage, error) {
	b, err := compactPart(part)
	if err != nil || !contract.ValidJSONUnicode(b) {
		return nil, contract.ErrUnauthenticated
	}
	d := json.NewDecoder(bytes.NewReader(b))
	if start, err := d.Token(); err != nil || start != json.Delim('{') {
		return nil, contract.ErrUnauthenticated
	}
	fields := make(map[string]json.RawMessage)
	for d.More() {
		raw, err := d.Token()
		if err != nil {
			return nil, contract.ErrUnauthenticated
		}
		name, ok := raw.(string)
		if !ok || fields[name] != nil {
			return nil, contract.ErrUnauthenticated
		}
		var value json.RawMessage
		if err := d.Decode(&value); err != nil {
			return nil, contract.ErrUnauthenticated
		}
		fields[name] = value
	}
	if end, err := d.Token(); err != nil || end != json.Delim('}') {
		return nil, contract.ErrUnauthenticated
	}
	if _, err := d.Token(); err != io.EOF {
		return nil, contract.ErrUnauthenticated
	}
	return fields, nil
}

func claimText(raw json.RawMessage) string {
	var value string
	if json.Unmarshal(raw, &value) == nil {
		return value
	}
	return ""
}

func claimInteger(raw json.RawMessage) (int64, bool) {
	var value int64
	if json.Unmarshal(raw, &value) != nil || strconv.FormatInt(value, 10) != string(raw) || value < 0 || value > maxSafe {
		return 0, false
	}
	return value, true
}

func readAudiences(raw json.RawMessage) []string {
	if value := claimText(raw); value != "" {
		return []string{value}
	}
	var result []string
	if json.Unmarshal(raw, &result) != nil || len(result) == 0 {
		return nil
	}
	seen := make(map[string]bool, len(result))
	for _, value := range result {
		if value == "" || seen[value] {
			return nil
		}
		seen[value] = true
	}
	return result
}

type assertionProof struct{ Subject, KeyID, ProofID, FlowDigest string }

// Read only the claims that select the exchange. ZITADEL verifies the exact
// assertion signature using the independently registered machine key.
func readAssertion(raw, issuer, assertionID string, now time.Time) (assertionProof, error) {
	var proof assertionProof
	if len(raw) > 16384 || !sha256Format.MatchString(assertionID) {
		return proof, contract.ErrUnauthenticated
	}
	parts := strings.Split(raw, ".")
	if len(parts) != 3 {
		return proof, contract.ErrUnauthenticated
	}
	if _, err := compactPart(parts[2]); err != nil {
		return proof, err
	}
	header, err := assertionFields(parts[0])
	if err != nil {
		return proof, err
	}
	key := claimText(header["kid"])
	for name := range header {
		if name != "typ" && name != "alg" && name != "kid" {
			return proof, contract.ErrUnauthenticated
		}
	}
	if claimText(header["alg"]) != "RS256" || !identifier(key) ||
		(header["typ"] != nil && claimText(header["typ"]) != "JWT") {
		return proof, contract.ErrUnauthenticated
	}
	claims, err := assertionFields(parts[1])
	if err != nil {
		return proof, err
	}
	for name := range claims {
		switch name {
		case "iss", "sub", "aud", "iat", "exp", "jti", "nbf":
		default:
			return proof, contract.ErrUnauthenticated
		}
	}
	subject := claimText(claims["sub"])
	audiences := readAudiences(claims["aud"])
	issued, validIssue := claimInteger(claims["iat"])
	expires, validExpiry := claimInteger(claims["exp"])
	unix := now.Unix()
	if !identifier(subject) || claimText(claims["iss"]) != subject ||
		len(audiences) != 1 || audiences[0] != issuer || claimText(claims["jti"]) != assertionID ||
		!validIssue || !validExpiry || issued < unix-60 || issued > unix || expires <= unix || expires > issued+60 {
		return proof, contract.ErrUnauthenticated
	}
	if value, present := claims["nbf"]; present {
		notBefore, valid := claimInteger(value)
		if !valid || notBefore > unix {
			return proof, contract.ErrUnauthenticated
		}
	}
	return assertionProof{Subject: subject, KeyID: key, ProofID: digest(raw), FlowDigest: assertionID}, nil
}
