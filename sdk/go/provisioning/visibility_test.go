package provisioning

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"testing"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

func TestZitadelVisibility(t *testing.T) {
	data, err := os.ReadFile("../../../contracts/fixtures/provisioning-visibility.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct {
		Name     string
		Created  bool
		Reads    []string
		Expected string
		Attempts int
	}
	if err := json.Unmarshal(data, &cases); err != nil {
		t.Fatal(err)
	}
	for _, tc := range cases {
		t.Run(tc.Name, func(t *testing.T) {
			t.Parallel()
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			attempts := 0
			found, err := readZitadel(ctx, tc.Created, func() (bool, error) {
				attempts++
				switch tc.Reads[attempts-1] {
				case "found":
					return true, nil
				case "missing":
					return false, nil
				case "cancelled":
					cancel()
					return false, nil
				case "unavailable":
					return false, contract.ErrUnavailable
				default:
					t.Fatal("invalid fixture")
					return false, nil
				}
			})
			var wantErr error
			switch tc.Expected {
			case "cancelled":
				wantErr = contract.ErrCancelled
			case "unavailable":
				wantErr = contract.ErrUnavailable
			}
			if attempts != tc.Attempts || found != (tc.Expected == "found") || !errors.Is(err, wantErr) {
				t.Fatalf("got found=%v, error=%v, attempts=%d, expected %s in %d", found, err, attempts, tc.Expected, tc.Attempts)
			}
		})
	}
}
