package signin

import (
	"crypto/rand"
	"encoding/base64"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

// PKCE is an S256 challenge and its corresponding verifier for one sign-in attempt.
type PKCE struct {
	Verifier            string
	CodeChallenge       string
	CodeChallengeMethod string
}

// NewPKCE creates an independent S256 challenge and verifier.
func NewPKCE() (PKCE, error) {
	var raw [32]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return PKCE{}, contract.ErrUnavailable
	}
	verifier := base64.RawURLEncoding.EncodeToString(raw[:])
	return PKCE{
		Verifier:            verifier,
		CodeChallenge:       pkce(verifier),
		CodeChallengeMethod: "S256",
	}, nil
}
