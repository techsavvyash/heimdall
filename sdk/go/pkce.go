package heimdall

import "github.com/techsavvyash/heimdall/sdk/go/internal/signin"

// PKCE is an S256 challenge and its corresponding verifier for one sign-in attempt.
type PKCE = signin.PKCE

// NewPKCE creates a fresh pair for native or CLI sign-in. Supply CodeChallenge
// to Begin and keep Verifier private until submitting it to Advance at callback.
func NewPKCE() (PKCE, error) {
	return signin.NewPKCE()
}
