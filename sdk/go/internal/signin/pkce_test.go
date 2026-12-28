package signin

import (
	"encoding/json"
	"os"
	"testing"
)

func TestPKCERFC7636(t *testing.T) {
	raw, err := os.ReadFile("../../../../contracts/fixtures/pkce.json")
	if err != nil {
		t.Fatal(err)
	}
	var vector PKCE
	if err := json.Unmarshal(raw, &vector); err != nil {
		t.Fatal(err)
	}
	if !verifierPattern.MatchString(vector.Verifier) ||
		vector.CodeChallengeMethod != "S256" ||
		pkce(vector.Verifier) != vector.CodeChallenge {
		t.Fatal("sign-in PKCE does not match RFC 7636 Appendix B")
	}
}
