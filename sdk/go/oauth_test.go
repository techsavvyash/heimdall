package heimdall

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
	"github.com/techsavvyash/heimdall/sdk/go/internal/execution"
)

func TestOAuthResourceConfiguration(t *testing.T) {
	const permission = "invoice.read"
	registry, err := execution.NewRegistry([]execution.ClientPolicy{{
		ClientID: "native", Principals: []string{"human"}, Modes: []string{"independent"}, AllGranted: true,
	}}, func(name, _ string) bool { return name == permission })
	if err != nil {
		t.Fatal(err)
	}
	manifest := contract.Manifest{Permissions: []string{permission}}
	if o, err := captureOAuth(nil, registry, manifest); err != nil || o != nil {
		t.Fatal("OAuth must be opt-in")
	}
	link := OAuthSessionLink{
		SessionCredential: SessionCredential{ClientID: "native", Handle: strings.Repeat("A", 43)},
		Subject:           "unrelated", WorkspaceID: "acme",
	}
	resolve := func(context.Context, OAuthGrant) (*OAuthSessionLink, error) { return &link, nil }
	client := OAuthResourceClient{ClientID: "desktop", SessionClientID: "native", Permissions: map[string]string{permission: "read"}}
	options := &OAuthResourceOptions{Resource: "https://api.example/mcp", Clients: []OAuthResourceClient{client}, ResolveSession: resolve}
	if _, err := captureOAuth(options, nil, manifest); !errors.Is(err, ErrInvalidArgument) {
		t.Fatal("missing registry", err)
	}
	for _, clients := range [][]OAuthResourceClient{
		{}, {client, client},
		{{ClientID: "bad client", SessionClientID: "native", Permissions: client.Permissions}},
		{{ClientID: "desktop", SessionClientID: "unknown", Permissions: client.Permissions}},
		{{ClientID: "desktop", SessionClientID: "native"}},
		{{ClientID: "desktop", SessionClientID: "native", Permissions: map[string]string{"invoice.edit": "write"}}},
		{{ClientID: "desktop", SessionClientID: "native", Permissions: map[string]string{permission: "openid"}}},
	} {
		invalid := *options
		invalid.Clients = clients
		if _, err := captureOAuth(&invalid, registry, manifest); !errors.Is(err, ErrInvalidArgument) {
			t.Fatal("invalid client", err)
		}
	}
	config, err := captureOAuth(options, registry, manifest)
	if err != nil {
		t.Fatal(err)
	}
	client.Permissions[permission] = "wider"
	if config.clients["desktop"].Permissions[permission] != "read" || config.format != "jwt" {
		t.Fatal("unstable captured policy")
	}
	resource := &OAuthResource{oauthOptions: config}
	key := OAuthGrant{Issuer: "https://login.example", SessionIssuer: "https://login.example", Subject: "reader", SessionClientID: "native"}
	if _, err := resource.link(t.Context(), key); !errors.Is(err, ErrUnauthenticated) {
		t.Fatal("same issuer remapped subject", err)
	}
	link.Subject = key.Subject
	if got, err := resource.link(t.Context(), key); err != nil || got != link {
		t.Fatal("expected the linked session", err)
	}
}
