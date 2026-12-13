package signin

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

type flowState struct {
	Version          int              `json:"version"`
	WorkspaceID      string           `json:"workspaceId,omitempty"`
	Intent           Intent           `json:"intent"`
	Method           Method           `json:"method"`
	InvitationRef    string           `json:"invitationRef,omitempty"`
	PolicyStamp      string           `json:"policyStamp"`
	Flow             string           `json:"flow"`
	State            string           `json:"state"`
	Challenge        string           `json:"challenge"`
	Verifier         string           `json:"verifier,omitempty"`
	AuthRequestID    string           `json:"authRequestId,omitempty"`
	IntentID         string           `json:"intentId,omitempty"`
	AuthorizationURL string           `json:"authorizationUrl,omitempty"`
	Subject          string           `json:"subject,omitempty"`
	Session          *ProviderSession `json:"session,omitempty"`
	UpstreamSubject  string           `json:"upstreamSubject,omitempty"`
	CodeDigest       string           `json:"codeDigest,omitempty"`
}

func sealAAD(key FlowKey, step Step, expiresAt int64) []byte {
	scope := key.Scope
	raw, _ := json.Marshal([]any{1, scope.ProductID, scope.Environment, scope.Issuer, scope.ClientID,
		scope.Audience, key.RefDigest, key.BrowserDigest, step, expiresAt})
	return raw
}

func newSealer(key [32]byte) (cipher.AEAD, error) {
	block, err := aes.NewCipher(key[:])
	if err != nil {
		return nil, contract.ErrInvalidArgument
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, contract.ErrUnavailable
	}
	return aead, nil
}

func seal(aead cipher.AEAD, key FlowKey, step Step, expiresAt int64, payload flowState) (StoredStep, error) {
	encoded, err := json.Marshal(payload)
	if err != nil {
		return StoredStep{}, contract.ErrUnavailable
	}
	nonce := make([]byte, aead.NonceSize())
	_, _ = rand.Read(nonce)
	sealed := aead.Seal(nonce, nonce, encoded, sealAAD(key, step, expiresAt))
	return StoredStep{Step: step, ExpiresAt: expiresAt, Sealed: base64.RawURLEncoding.EncodeToString(sealed)}, nil
}

func unseal(aead cipher.AEAD, key FlowKey, step StoredStep) (flowState, error) {
	if !visible(step.Sealed, 32768) {
		return flowState{}, contract.ErrUnavailable
	}
	data, err := base64.RawURLEncoding.Strict().DecodeString(step.Sealed)
	if err != nil || len(data) <= aead.NonceSize()+aead.Overhead() {
		return flowState{}, contract.ErrUnavailable
	}
	encoded, err := aead.Open(nil, data[:aead.NonceSize()], data[aead.NonceSize():], sealAAD(key, step.Step, step.ExpiresAt))
	var value flowState
	if err != nil || !contract.ValidJSONUnicode(encoded) || json.Unmarshal(encoded, &value) != nil || value.Version != 1 {
		return flowState{}, contract.ErrUnavailable
	}
	return value, nil
}
