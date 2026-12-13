package binding

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"fmt"
	"net/netip"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

const maxSafe = 1<<53 - 1

var (
	idPattern     = regexp.MustCompile(`^[A-Za-z0-9_-]{1,128}$`)
	digestPattern = regexp.MustCompile(`^[0-9a-f]{64}$`)
	familyPattern = regexp.MustCompile(`^[0-9a-f]{32}$`)
)

func ValidateScope(scope Scope) error {
	return validScope(context.Background(), scope)
}

func validScope(ctx context.Context, scope Scope) error {
	if ctx == nil {
		return contract.ErrInvalidArgument
	}
	if err := contract.CheckCancellation(ctx); err != nil {
		return err
	}
	if !idPattern.MatchString(scope.ProductID) || len(scope.ProductID) > 64 ||
		!idPattern.MatchString(scope.Environment) || len(scope.Environment) > 64 ||
		!idPattern.MatchString(scope.Audience) || !contract.ValidClientID(scope.ClientID) ||
		!validIssuer(scope.Issuer) {
		return contract.ErrInvalidArgument
	}
	return nil
}

func validIssuer(issuer string) bool {
	profile := "production"
	if strings.HasPrefix(issuer, "http://127.0.0.1:") {
		profile = "loopback"
	}
	if contract.ValidateEndpoint(issuer, profile) != nil {
		return false
	}
	u, err := url.Parse(issuer)
	if err != nil || issuer != u.Scheme+"://"+u.Host ||
		u.Scheme == "https" && u.Port() == "443" ||
		u.Scheme == "http" && (u.Port() == "" || u.Port() == "80") {
		return false
	}
	if strings.HasPrefix(u.Host, "[") {
		host := u.Hostname()
		ip, err := netip.ParseAddr(host)
		if err != nil {
			return false
		}
		if ip.Is4In6() {
			raw := ip.As4()
			return host == fmt.Sprintf("::ffff:%x:%x",
				binary.BigEndian.Uint16(raw[:2]), binary.BigEndian.Uint16(raw[2:]))
		}
		return ip.String() == host
	}
	return true
}

func validMillis(value int64) bool {
	return value > 0 && value <= maxSafe
}

func principal(issuer, subject string) (string, error) {
	if strings.ContainsRune(subject, 0) {
		return "", contract.ErrInvalidArgument
	}
	return contract.EncodeIdentity(issuer, subject)
}

func evidencePrincipal(scope Scope, evidence Evidence, kind EvidenceKind, source EvidenceSource) (string, error) {
	if !evidence.Active || evidence.Kind != kind || evidence.Source != source ||
		evidence.Issuer != scope.Issuer || !slices.Contains(evidence.Audience, scope.Audience) ||
		slices.Contains(evidence.Audience, "") || source == RefreshExchange && evidence.FlowDigest != "" ||
		!validMillis(evidence.ExpiresAt) || evidence.ExpiresAt <= time.Now().UnixMilli() ||
		!digestPattern.MatchString(evidence.ProofID) {
		return "", contract.ErrUnauthenticated
	}
	expectedClient := scope.ClientID
	if kind == MachineEvidence {
		expectedClient = evidence.Subject
	}
	if evidence.ClientID != expectedClient {
		return "", contract.ErrUnauthenticated
	}
	encoded, err := principal(scope.Issuer, evidence.Subject)
	if err != nil {
		return "", contract.ErrUnauthenticated
	}
	return encoded, nil
}

// SecretDigest fingerprints an opaque binding secret in its canonical encoding.
func SecretDigest(secret string) (string, error) {
	if len(secret) != base64.RawURLEncoding.EncodedLen(32) {
		return "", contract.ErrUnauthenticated
	}
	raw, err := base64.RawURLEncoding.Strict().DecodeString(secret)
	if err != nil || len(raw) != 32 || base64.RawURLEncoding.EncodeToString(raw) != secret {
		return "", contract.ErrUnauthenticated
	}
	return digest(raw), nil
}

func newSecret() (secret, hash string) {
	var raw [32]byte
	rand.Read(raw[:])
	return base64.RawURLEncoding.EncodeToString(raw[:]), digest(raw[:])
}

func newFamilyID() string {
	var raw [16]byte
	rand.Read(raw[:])
	return hex.EncodeToString(raw[:])
}

func digest(value []byte) string {
	hash := sha256.Sum256(value)
	return hex.EncodeToString(hash[:])
}

func validManagement(management Management) bool {
	return idPattern.MatchString(management.Actor) && idPattern.MatchString(management.OperationID)
}

func validExecution(credentialID, executionID string) bool {
	return idPattern.MatchString(credentialID) && idPattern.MatchString(executionID)
}
