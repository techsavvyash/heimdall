// Package heimdalltest provides isolated in-memory workspace authorization fixtures.
package heimdalltest

import (
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"time"

	heimdall "github.com/techsavvyash/heimdall/sdk/go"
	"github.com/techsavvyash/heimdall/sdk/go/internal/configuration"
	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
	"github.com/techsavvyash/heimdall/sdk/go/internal/execution"
	"github.com/techsavvyash/heimdall/sdk/go/internal/identity"
)

// IdentityFixture binds a test authentication label to a human and client.
// ExpiresAt is the exclusive Unix timestamp in milliseconds.
type IdentityFixture struct {
	Label         string   `json:"label"`
	Subject       string   `json:"subject"`
	ClientID      string   `json:"clientId"`
	GrantedScopes []string `json:"grantedScopes,omitempty"`
	ExpiresAt     int64    `json:"expiresAt"`
}

// Membership grants a subject predefined roles in one workspace.
type Membership struct {
	WorkspaceID string   `json:"workspaceId"`
	Subject     string   `json:"subject"`
	Roles       []string `json:"roles"`
}

// Options configures one isolated fixture. Provide a deterministic Clock that
// can be called concurrently when concurrent application requests are tested.
type Options struct {
	Issuer              string
	Environment         string
	PolicyVersion       string
	ClientPolicies      []heimdall.ClientPolicy
	Identities          []IdentityFixture
	Members             []Membership
	Clock               func() time.Time
	IdentityFreshnessMs *int64
}

// ErrUnsupported identifies a policy or operation outside the in-memory profile.
var ErrUnsupported = errors.New("unsupported Heimdall testing feature")

var (
	identifier    = regexp.MustCompile(`^[A-Za-z0-9_-]{1,128}$`)
	environmentID = regexp.MustCompile(`^[a-z][a-z0-9_-]{0,63}$`)
)

type membershipGrants struct {
	roles       []string
	permissions map[string]bool
}
type membershipKey struct{ workspace, subject string }

func validTime(value int64) bool { return value >= 0 && value <= 9007199254740991 }

// New creates fixtures for predefined workspace roles and independent human clients.
func New(manifestJSON []byte, options Options) (*Heimdall, error) {
	freshness := int64(60_000)
	if options.IdentityFreshnessMs != nil {
		freshness = *options.IdentityFreshnessMs
	}
	if !environmentID.MatchString(options.Environment) || !identifier.MatchString(options.PolicyVersion) ||
		options.Clock == nil || freshness < 0 || freshness > 60_000 {
		return nil, heimdall.ErrInvalidArgument
	}
	if err := contract.ValidateEndpoint(options.Issuer, "loopback"); err != nil {
		return nil, err
	}
	manifest, err := configuration.ParseManifest(manifestJSON)
	if err != nil {
		return nil, err
	}
	for clientKey, client := range manifest.Clients {
		if err := contract.ValidateManifestBinding(manifest, contract.Binding{
			ProductID: manifest.ProductID, ManifestVersion: manifest.Version,
			ClientKey: clientKey, TransportProfile: client.TransportProfile,
		}); err != nil {
			return nil, err
		}
		break
	}
	if manifest.Resources != nil {
		return nil, fmt.Errorf("%w (resource)", ErrUnsupported)
	}
	if manifest.RolePolicy != nil || manifest.WorkspaceRoleControls != nil {
		return nil, fmt.Errorf("%w (workspace role policy)", ErrUnsupported)
	}
	for _, client := range options.ClientPolicies {
		if slices.Contains(client.Principals, "agent") || slices.Contains(client.Modes, "delegated") || slices.Contains(client.Modes, "instructed") {
			return nil, fmt.Errorf("%w (client policy)", ErrUnsupported)
		}
		for _, control := range client.Administration {
			if control != "roles.list" {
				return nil, fmt.Errorf("%w (client policy)", ErrUnsupported)
			}
		}
		for _, rule := range client.Permissions {
			if rule.ResourceType != "" || rule.DelegateWith != "" || rule.RequestWith != "" || rule.RecipientWith != "" {
				return nil, fmt.Errorf("%w (client policy)", ErrUnsupported)
			}
		}
	}
	clients, err := execution.NewRegistry(options.ClientPolicies, func(permission, resourceType string) bool {
		return resourceType == "" && slices.Contains(manifest.Permissions, permission)
	})
	if err != nil {
		return nil, err
	}
	fixtures := make(map[string]IdentityFixture, len(options.Identities))
	for _, fixture := range options.Identities {
		if !identifier.MatchString(fixture.Label) || fixtures[fixture.Label].Label != "" ||
			!clients.Accepts(fixture.ClientID, "human", "independent") || !validTime(fixture.ExpiresAt) {
			return nil, heimdall.ErrInvalidArgument
		}
		if err := checkSubject(options.Issuer, fixture.Subject); err != nil {
			return nil, err
		}
		for _, scope := range fixture.GrantedScopes {
			if scope == "" || strings.Contains(scope, " ") {
				return nil, heimdall.ErrInvalidArgument
			}
		}
		scopes, err := contract.GrantedScopes(map[string]any{"scope": strings.Join(fixture.GrantedScopes, " ")})
		if err != nil {
			return nil, heimdall.ErrInvalidArgument
		}
		fixture.GrantedScopes = scopes
		fixtures[fixture.Label] = fixture
	}

	memberships := make(map[membershipKey]membershipGrants, len(options.Members))
	for _, member := range options.Members {
		key := membershipKey{member.WorkspaceID, member.Subject}
		if _, exists := memberships[key]; exists || !identifier.MatchString(member.WorkspaceID) {
			return nil, heimdall.ErrInvalidArgument
		}
		if err := checkSubject(options.Issuer, member.Subject); err != nil {
			return nil, err
		}
		roles := slices.Clone(member.Roles)
		slices.Sort(roles)
		if len(slices.Compact(roles)) != len(roles) {
			return nil, heimdall.ErrInvalidArgument
		}
		permissions := make(map[string]bool)
		for _, role := range roles {
			values, known := manifest.Roles[role]
			if !known {
				return nil, heimdall.ErrInvalidArgument
			}
			for _, permission := range values {
				permissions[permission] = true
			}
		}
		memberships[key] = membershipGrants{roles, permissions}
	}

	if freshness == 0 {
		freshness = 5000
	}
	return &Heimdall{
		issuer: options.Issuer, environment: options.Environment, policy: options.PolicyVersion, product: manifest.ProductID,
		clock: options.Clock, freshness: freshness, principals: &identity.FixturePrincipals{},
		clients: clients, fixtures: fixtures, memberships: memberships, actions: manifest.Permissions,
	}, nil
}

func checkSubject(issuer, subject string) error {
	if strings.HasPrefix(subject, "heimdall_agent_") {
		return heimdall.ErrInvalidArgument
	}
	_, err := contract.EncodeIdentity(issuer, subject)
	return err
}
