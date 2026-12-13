package heimdall

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"sync/atomic"
	"testing"

	"github.com/techsavvyash/heimdall/sdk/go/internal/configuration"
	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
	"github.com/techsavvyash/heimdall/sdk/go/internal/rolepolicy"
)

func TestCapturePreviousRolePolicyModels(t *testing.T) {
	raw, err := os.ReadFile("../../contracts/fixtures/workspace-role-policy.json")
	if err != nil {
		t.Fatal(err)
	}
	var f struct{ DefaultManifest contract.Manifest }
	if err := json.Unmarshal(raw, &f); err != nil {
		t.Fatal(err)
	}
	var previous *configuration.Deployment
	var candidate *configuration.Deployment
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer current-key" || r.URL.Path != "/stores/store/authorization-models/previous" {
			http.Error(w, "wrong pin or credential", http.StatusBadRequest)
			return
		}
		artifact := previous.Artifact()
		if calls.Add(1) == 2 {
			artifact = candidate.Artifact()
		}
		artifact.Model["id"] = "previous"
		_ = json.NewEncoder(w).Encode(map[string]any{"authorization_model": artifact.Model})
	}))
	defer server.Close()
	manifest := f.DefaultManifest
	client := manifest.Clients["web"]
	client.TransportProfile = "loopback"
	manifest.Clients["web"] = client
	manifest.WorkspaceRoleControls = &contract.WorkspaceRoleControls{
		EditPredefined: true, CustomRoles: &contract.CustomRoleControls{Enabled: true, AllowedPermissions: []string{"document.read"}, AssignmentRoles: []string{"owner"}},
	}
	cfg := configuration.Config{
		SchemaVersion: 1, ProductID: manifest.ProductID, Environment: "test", Issuer: "https://issuer.example.com",
		Audience: "workspace-api", ClientID: "web-client", ClientKey: "web", ZitadelProjectID: "project",
		ManifestVersion: 1, TransportProfile: "loopback",
	}
	cfg.OpenFGA.URL, cfg.OpenFGA.StoreID, cfg.OpenFGA.ModelID = server.URL, "store", "previous"
	encode := func(input any) []byte {
		raw, err := json.Marshal(input)
		if err != nil {
			t.Fatal(err)
		}
		return raw
	}
	old := RolePolicyDeployment{ConfigJSON: encode(cfg), ManifestJSON: encode(manifest)}
	previous, err = configuration.Parse(old.ConfigJSON, old.ManifestJSON)
	if err != nil {
		t.Fatal(err)
	}
	cfgNext := cfg
	cfgNext.ManifestVersion, cfgNext.OpenFGA.ModelID = 2, "candidate"
	manifest.Version = 2
	manifest.WorkspaceRoleControls.EditPredefined = false
	candidate, err = configuration.Parse(encode(cfgNext), encode(manifest))
	if err != nil {
		t.Fatal(err)
	}
	options := &WorkspaceRolePolicyOptions{PreviousDeployments: []RolePolicyDeployment{old}}
	var credentials atomic.Int32
	credential := func(context.Context) (string, error) { credentials.Add(1); return "current-key", nil }
	for _, change := range []func(*configuration.Config){
		func(c *configuration.Config) { c.Environment = "other" },
		func(c *configuration.Config) { c.ClientID = "alternate" },
		func(c *configuration.Config) { c.OpenFGA.URL = "https://other.example.com" },
		func(c *configuration.Config) { c.OpenFGA.StoreID = "other" },
	} {
		altered := cfg
		change(&altered)
		if _, err := capturePreviousRolePolicyModels(candidate, &WorkspaceRolePolicyOptions{PreviousDeployments: []RolePolicyDeployment{
			{ConfigJSON: encode(altered), ManifestJSON: old.ManifestJSON},
		}}, credential); !errors.Is(err, ErrInvalidArgument) {
			t.Fatalf("mismatched model capture: %v", err)
		}
	}
	resolve, err := capturePreviousRolePolicyModels(candidate, options, credential)
	if err != nil {
		t.Fatal(err)
	}
	options.PreviousDeployments = nil
	if credentials.Load() != 0 || calls.Load() != 0 {
		t.Fatal("capture used credential or network")
	}
	binding := rolepolicy.Binding{StoreID: cfg.OpenFGA.StoreID, ModelID: cfg.OpenFGA.ModelID, ModelHash: previous.Artifact().ModelHash, ManifestVersion: cfg.ManifestVersion}
	unknown := binding
	unknown.ModelID = "unknown"
	if _, err := resolve(t.Context(), unknown); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("unknown pin: %v", err)
	}
	if credentials.Load() != 0 {
		t.Fatal("unknown binding used credentials")
	}
	if _, err := resolve(t.Context(), binding); err != nil {
		t.Fatal(err)
	}
	if _, err := resolve(t.Context(), binding); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("replacement model: %v", err)
	}
}
