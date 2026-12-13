package agents

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"maps"
	"os"
	"testing"
	"time"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

func TestSharedAssertionSelection(t *testing.T) {
	raw, err := os.ReadFile("../../../../contracts/fixtures/v06-agent-assertions.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixture struct {
		Issuer, AssertionID string
		Now                 int64
		Header, Claims      map[string]any
		Cases               []struct {
			Name, Outcome                   string
			Header, Claims                  map[string]any
			DuplicateClaim, DuplicateHeader bool
		}
	}
	if json.Unmarshal(raw, &fixture) != nil || len(fixture.Cases) == 0 {
		t.Fatal("invalid assertion fixture")
	}
	segment := func(t *testing.T, base, changes map[string]any, duplicate string) string {
		t.Helper()
		values := maps.Clone(base)
		maps.Copy(values, changes)
		raw, err := json.Marshal(values)
		if err != nil {
			t.Fatal(err)
		}
		if duplicate != "" {
			raw = append(raw[:len(raw)-1], []byte(","+duplicate+"}")...)
		}
		return base64.RawURLEncoding.EncodeToString(raw)
	}
	for _, test := range fixture.Cases {
		t.Run(test.Name, func(t *testing.T) {
			duplicateHeader, duplicateClaim := "", ""
			if test.DuplicateHeader {
				duplicateHeader = `"kid":"machine-key"`
			}
			if test.DuplicateClaim {
				duplicateClaim = `"sub":"machine-subject"`
			}
			header := segment(t, fixture.Header, test.Header, duplicateHeader)
			claims := segment(t, fixture.Claims, test.Claims, duplicateClaim)
			// Signature verification is an issuer exchange, outside assertion selection.
			proof, err := readAssertion(header+"."+claims+".AA", fixture.Issuer, fixture.AssertionID, time.UnixMilli(fixture.Now))
			switch test.Outcome {
			case "selected":
				if err != nil || proof.Subject != fixture.Claims["sub"] || proof.KeyID != fixture.Header["kid"] {
					t.Fatalf("unexpected selection outcome: %v", err)
				}
			case "unauthenticated":
				if !errors.Is(err, contract.ErrUnauthenticated) {
					t.Fatalf("unexpected refusal category: %v", err)
				}
			default:
				t.Fatal("invalid fixture result")
			}
		})
	}
}
