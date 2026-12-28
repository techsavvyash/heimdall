package heimdall_test

import (
	"crypto/sha256"
	"encoding/base64"
	"testing"

	"github.com/techsavvyash/heimdall/sdk/go"
)

func TestNewPKCE(t *testing.T) {
	first, err := heimdall.NewPKCE()
	if err != nil {
		t.Fatal(err)
	}
	second, err := heimdall.NewPKCE()
	if err != nil {
		t.Fatal(err)
	}
	for _, pair := range []heimdall.PKCE{first, second} {
		raw, err := base64.RawURLEncoding.Strict().DecodeString(pair.Verifier)
		if err != nil || len(raw) != 32 || base64.RawURLEncoding.EncodeToString(raw) != pair.Verifier {
			t.Fatal("verifier is not 32 bytes of unpadded base64url")
		}
		want := sha256.Sum256([]byte(pair.Verifier))
		if pair.CodeChallengeMethod != "S256" || pair.CodeChallenge != base64.RawURLEncoding.EncodeToString(want[:]) {
			t.Fatal("challenge does not match the verifier")
		}
	}
	if first.Verifier == second.Verifier || first.CodeChallenge == second.CodeChallenge {
		t.Fatal("successive pairs must be independent")
	}
}
