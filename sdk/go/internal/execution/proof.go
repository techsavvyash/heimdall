package execution

import (
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
	"regexp"
	"strings"
	"unicode/utf8"
)

type Scope struct{ ProductID, Environment, Issuer, Audience string }
type Person struct{ Kind, Issuer, Subject string }
type Assignment struct {
	Actor                                                                        Person
	ClientID, WorkspaceID, Audience, WorkloadID, SenderDigest, ExecutionID, Mode string
	ExpiresAt                                                                    int64
	AuthorityReference, CredentialID, SpiffeID                                   string
}

// Reference frames UTF-8 components. It provides correlation only, never bearer access.
func Reference(domain string, fields ...string) string {
	h := sha256.New()
	h.Write([]byte("heimdall.execution.v1\x00"))
	for _, part := range append([]string{domain}, fields...) {
		h.Write(binary.BigEndian.AppendUint32(nil, uint32(len(part))))
		h.Write([]byte(part))
	}
	return hex.EncodeToString(h.Sum(nil))
}

var id = regexp.MustCompile("^[A-Za-z0-9_-]{1,128}$")
var digest = regexp.MustCompile("^[a-f0-9]{64}$")

func (s Scope) Matches(a Person) bool {
	return a.Issuer == s.Issuer && len(a.Subject) > 0 && len(a.Subject) <= 1024 && utf8.ValidString(a.Subject) && (a.Kind == "human" || a.Kind == "agent") &&
		strings.HasPrefix(a.Subject, "heimdall_agent_") == (a.Kind == "agent")
}
func (s Scope) BindProof(r *Registry, a Assignment, now int64) (string, error) {
	if !s.Matches(a.Actor) || !id.MatchString(a.ExecutionID) || !id.MatchString(a.WorkspaceID) || !id.MatchString(a.WorkloadID) ||
		a.ExpiresAt > 9007199254740991 || a.ExpiresAt <= now || a.Audience != s.Audience || !digest.MatchString(a.SenderDigest) ||
		a.Mode == "" || !r.Accepts(a.ClientID, a.Actor.Kind, a.Mode) ||
		(a.Actor.Kind == "agent" && !id.MatchString(a.CredentialID)) || (a.Actor.Kind == "human" && (a.CredentialID != "" || a.SpiffeID != "")) ||
		(a.SpiffeID != "" && (!strings.HasPrefix(a.SpiffeID, "spiffe://") || len(a.SpiffeID) > 2048 || !utf8.ValidString(a.SpiffeID))) ||
		a.Mode == "independent" && a.AuthorityReference != "" || a.Mode != "independent" && !id.MatchString(a.AuthorityReference) {
		return "", contract.ErrUnauthenticated
	}
	actor, err := contract.EncodeIdentity(a.Actor.Issuer, a.Actor.Subject)
	if err != nil {
		return "", err
	}
	return Reference("assignment", s.ProductID, s.Environment, a.WorkspaceID, a.Actor.Kind, actor, a.ClientID, a.Audience, a.WorkloadID, a.SpiffeID, a.CredentialID, a.SenderDigest, a.ExecutionID, a.Mode, a.AuthorityReference), nil
}
