package binding

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

func TestOriginValidation(t *testing.T) {
	for _, valid := range []string{
		"https://identity.example", "https://identity.example:9443",
		"https://[2001:db8::1]:4433", "https://[::ffff:c000:201]", "http://127.0.0.1:9000",
	} {
		if !validIssuer(valid) {
			t.Errorf("rejected normalized issuer %s", valid)
		}
	}
	for _, invalid := range []string{
		"", "https://IDENTITY.example", "https://identity.example:443",
		"https://identity.example/", "https://identity.example?x=y", "https://identity.example:09443",
		"https://identity.example#fragment", "https://user@identity.example",
		"https://[2001:0db8::1]", "http://identity.example:9000", "http://localhost:9000",
		"http://127.0.0.1", "http://127.0.0.1:80",
	} {
		if validIssuer(invalid) {
			t.Errorf("accepted unnormalized or unsupported issuer %s", invalid)
		}
	}
}

func TestEvidenceRefusalsDoNotDispatch(t *testing.T) {
	ctx := context.Background()
	cases := map[string]func(*Evidence){
		"raw bearer":        func(e *Evidence) { *e = Evidence{} },
		"inactive":          func(e *Evidence) { e.Active = false },
		"wrong source":      func(e *Evidence) { e.Source = RefreshExchange },
		"wrong kind":        func(e *Evidence) { e.Kind = MachineEvidence },
		"wrong issuer":      func(e *Evidence) { e.Issuer += "/" },
		"wrong audience":    func(e *Evidence) { e.Audience = []string{"other"} },
		"empty audience":    func(e *Evidence) { e.Audience = append(e.Audience, "") },
		"missing flow":      func(e *Evidence) { e.FlowDigest = "" },
		"swapped flow":      func(e *Evidence) { e.FlowDigest = strings.Repeat("b", 64) },
		"wrong client":      func(e *Evidence) { e.ClientID = "different-client@ledger" },
		"expired":           func(e *Evidence) { e.ExpiresAt = time.Now().UnixMilli() - 1 },
		"unsafe expiry":     func(e *Evidence) { e.ExpiresAt = maxSafe + 1 },
		"uppercase digest":  func(e *Evidence) { e.ProofID = strings.Repeat("A", 64) },
		"empty subject":     func(e *Evidence) { e.Subject = "" },
		"subject with NUL":  func(e *Evidence) { e.Subject = "abc\x00def" },
		"invalid UTF8":      func(e *Evidence) { e.Subject = "abc\xffdef" },
		"oversized subject": func(e *Evidence) { e.Subject = strings.Repeat("å", 513) },
	}
	for name, alter := range cases {
		t.Run(name, func(t *testing.T) {
			script := &scriptedDB{}
			store := openScript(t, script)
			evidence := humanEvidence()
			flow, flowDigest := newSecret()
			evidence.FlowDigest = flowDigest
			alter(&evidence)
			_, err := store.IssueHuman(ctx, testScope, HumanIssue{
				Flow: flow, Evidence: evidence, ExpiresAt: time.Now().Add(time.Minute).UnixMilli(),
			})
			if !errors.Is(err, contract.ErrUnauthenticated) || script.settings != "" || script.query != "" {
				t.Fatal("untrusted evidence was not refused before storage", err)
			}
		})
	}
	if _, err := principal(testScope.Issuer, strings.Repeat("å", 512)); err != nil {
		t.Fatal("valid 1024-byte UTF8 subject was rejected")
	}
}

func TestSecretAndRegistrationErrors(t *testing.T) {
	ctx := context.Background()
	script := &scriptedDB{}
	store := openScript(t, script)
	canonical := strings.Repeat("A", 43)
	noncanonical := canonical[:42] + "B"
	for _, value := range []string{"", canonical + "=", noncanonical, strings.Repeat("?", 43)} {
		if _, err := store.Verify(ctx, testScope, value, nil); !errors.Is(err, contract.ErrUnauthenticated) {
			t.Fatal("noncanonical secret was not refused", err)
		}
	}
	if _, err := store.Verify(ctx, testScope, canonical, &ExecutionBinding{CredentialID: "slot"}); !errors.Is(err, contract.ErrUnauthenticated) {
		t.Fatal("partial execution binding was not refused", err)
	}
	evidence := humanEvidence()
	evidence.FlowDigest = checkedDigest(t, canonical)
	bad := "not-a-digest"
	if _, err := store.IssueHuman(ctx, testScope, HumanIssue{
		Flow: canonical, Evidence: evidence, ExpiresAt: evidence.ExpiresAt, RefreshDigest: &bad,
	}); !errors.Is(err, contract.ErrUnauthenticated) {
		t.Fatal("malformed refresh digest was not refused", err)
	}
	if _, err := store.Begin(ctx, testScope, &ExecutionBinding{CredentialID: "slot"}); !errors.Is(err, contract.ErrInvalidArgument) {
		t.Fatal("partial machine flow binding was not refused", err)
	}
	evidence.Kind, evidence.Source = MachineEvidence, MachineAssertion
	evidence.ClientID = evidence.Subject
	if _, err := store.IssueMachine(ctx, testScope, MachineIssue{
		Flow: canonical, Evidence: evidence, ExpiresAt: evidence.ExpiresAt,
		CredentialID: "slot", ExecutionID: "execution",
	}); !errors.Is(err, contract.ErrUnauthenticated) {
		t.Fatal("machine assertion without a key ID was not refused", err)
	}
	mgmt := Management{"ops", "bind-op"}
	input := BindCredential{
		Management: mgmt, AgentID: "my-agent", CredentialID: "slot",
		Registration: MachineRegistration{Kind: MachineEvidence, Issuer: testScope.Issuer, Subject: "my-machine"},
	}
	for _, keys := range [][]string{nil, {"key-a", "key-b"}} {
		input.Registration.KeyIDs = keys
		if _, err := store.Bind(ctx, testScope, input); !errors.Is(err, contract.ErrInvalidArgument) {
			t.Fatal("ambiguous machine registration was not refused", err)
		}
	}
	input.Registration.KeyIDs = []string{"provider-key"}
	input.Registration.Issuer = "https://wrong-issuer.example"
	if _, err := store.Bind(ctx, testScope, input); !errors.Is(err, contract.ErrUnauthenticated) {
		t.Fatal("a different registration issuer was not refused", err)
	}
	input.Registration.Issuer = "https:malformed"
	if _, err := store.Bind(ctx, testScope, input); !errors.Is(err, contract.ErrInvalidArgument) {
		t.Fatal("malformed registration issuer was not refused", err)
	}
	input.Registration.Issuer, input.Registration.Subject = testScope.Issuer, "abc\x00bad"
	if _, err := store.Bind(ctx, testScope, input); !errors.Is(err, contract.ErrInvalidArgument) {
		t.Fatal("malformed registration subject was not refused", err)
	}
	input.Registration.Subject = "provider-subject"
	if _, err := store.Rotate(ctx, testScope, RotateCredential{input, input.CredentialID}); !errors.Is(err, contract.ErrInvalidArgument) {
		t.Fatal("same-slot rotation was not refused", err)
	}
	if _, err := store.Revoke(ctx, testScope, RevokeBinding{
		Management: mgmt, TargetType: TargetFamily, TargetID: "*",
	}); !errors.Is(err, contract.ErrInvalidArgument) {
		t.Fatal("wildcard revocation leaked into a family target", err)
	}
	if script.settings != "" || script.query != "" {
		t.Fatal("invalid requests reached storage")
	}
}
