package heimdall

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/techsavvyash/heimdall/sdk/go/internal/auditflow"
	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
	"github.com/techsavvyash/heimdall/sdk/go/internal/modelbinding"
)

type MemberQuery struct {
	Include []string
	Limit   int
	Cursor  string
}

type Member struct {
	Principal   string   `json:"principal"`
	Kind        string   `json:"kind"`
	DirectRoles []string `json:"directRoles"`
	Status      string   `json:"status"`
	// DisplayName can be present and empty. It is absent for a missing human profile.
	DisplayName *string `json:"displayName,omitempty"`
}

type MemberPage struct {
	Items      []Member `json:"items"`
	NextCursor string   `json:"nextCursor,omitempty"`
}

type MembershipDirectoryScope struct {
	ProductID, Environment, WorkspaceID string
}

type ZitadelMemberDirectoryOptions struct {
	DisplayNamePermission string
	Token                 func(context.Context, MembershipDirectoryScope) (string, error)
}

type MembershipDirectoryOptions struct {
	// Permission must be a workspace permission declared in the manifest.
	Permission  string
	ActiveKeyID string
	Keys        map[string][]byte
	// ResolveKind classifies a stable identity from the current registration. It returns "human" or "agent".
	ResolveKind func(context.Context, Identity) (string, error)
	// Enable HumanOnly in deployments that only admit human members, in place of ResolveKind.
	HumanOnly bool
	Zitadel   *ZitadelMemberDirectoryOptions
}

type membershipDirectory struct {
	permission string
	cipher     *contract.RecordCipher
	kind       func(context.Context, Identity) (string, error)
	zitadel    *zitadelMemberDirectory
}

func newMembershipDirectory(options *MembershipDirectoryOptions, permissions []string, issuer string) (*membershipDirectory, error) {
	if options == nil {
		return nil, nil
	}
	if !slices.Contains(permissions, options.Permission) || options.HumanOnly == (options.ResolveKind != nil) {
		return nil, ErrInvalidArgument
	}
	cipher, err := contract.NewRecordCipher(options.ActiveKeyID, options.Keys)
	if err != nil {
		return nil, err
	}
	directory := &membershipDirectory{permission: options.Permission, cipher: cipher, kind: options.ResolveKind}
	if z := options.Zitadel; z != nil {
		base, err := url.Parse(issuer)
		if err != nil || (base.EscapedPath() != "" && base.EscapedPath() != "/") ||
			!slices.Contains(permissions, z.DisplayNamePermission) || z.Token == nil {
			return nil, ErrInvalidArgument
		}
		directory.zitadel = &zitadelMemberDirectory{issuer: strings.TrimSuffix(issuer, "/"),
			permission: z.DisplayNamePermission, token: z.Token, client: modelbinding.HTTPClient(false)}
	}
	return directory, nil
}

const memberCursorLifetime = 15 * 60 * 1000

type memberCursor struct {
	SchemaVersion int    `json:"schemaVersion"`
	Phase         string `json:"phase"`
	Position      string `json:"position"`
	IssuedAt      int64  `json:"issuedAt"`
	ExpiresAt     int64  `json:"expiresAt"`
}

type memberCursorBinding struct {
	principal, storeID, modelID, policyVersion, permission, fieldPermission string
	manifestVersion, limit                                                  int
}

func memberCursorScope(scope MembershipDirectoryScope, binding memberCursorBinding) contract.RecordScope {
	value, _ := json.Marshal([]any{scope.WorkspaceID, binding.principal, binding.storeID, binding.modelID,
		binding.manifestVersion, binding.policyVersion, binding.permission, binding.fieldPermission, binding.limit})
	digest := sha256.Sum256(value)
	return contract.RecordScope{ProductID: scope.ProductID, Environment: scope.Environment,
		Kind: "membership_cursor", RecordKey: hex.EncodeToString(digest[:])}
}

func openMemberCursor(cipher *contract.RecordCipher, scope contract.RecordScope, cursor string, now int64) (memberCursor, error) {
	raw, err := cipher.Open(scope, cursor)
	var wire struct {
		memberCursor
		Position *string `json:"position"`
	}
	if err != nil || !contract.ValidJSONUnicode(raw) || json.Unmarshal(raw, &wire) != nil || wire.Position == nil {
		return memberCursor{}, ErrInvalidArgument
	}
	value := wire.memberCursor
	value.Position = *wire.Position
	if value.SchemaVersion != 1 || (value.Phase != "owners" && value.Phase != "members") ||
		len(value.Position) > 8192 || (value.Phase == "owners" && value.Position == "") ||
		value.IssuedAt < 0 || value.IssuedAt > now || value.ExpiresAt > 9007199254740991 ||
		value.ExpiresAt != value.IssuedAt+memberCursorLifetime || now >= value.ExpiresAt {
		return memberCursor{}, ErrInvalidArgument
	}
	return value, nil
}

// List returns an audited page of the current direct members and owners of this managed workspace.
func (m *Memberships) List(ctx context.Context, actor *Principal, query MemberQuery) (MemberPage, error) {
	if ctx == nil || m == nil || m.tenant == nil || m.tenant.client == nil || !tenantID.MatchString(m.tenant.id) ||
		query.Limit < 0 || query.Limit > 100 || len(query.Cursor) > 12000 ||
		(len(query.Include) != 0 && (len(query.Include) != 1 || query.Include[0] != "displayName")) {
		return MemberPage{}, ErrInvalidArgument
	}
	limit := query.Limit
	if limit == 0 {
		limit = 20
	}
	includeName := len(query.Include) == 1
	client := m.tenant.client
	port, runtime := client.membership, client.onboarding
	cfg, workspace := runtime.cfg, m.tenant.id
	scope := MembershipDirectoryScope{cfg.ProductID, cfg.Environment, workspace}
	workspaceScope := contract.WorkspaceScope{ProductID: cfg.ProductID, Environment: cfg.Environment, WorkspaceID: workspace}
	result := MemberPage{Items: make([]Member, 0, limit)}
	allowed, err := runtime.auth.CheckPermission(ctx, actor, workspace, "membership.list", cfg.OpenFGA.ModelID, cfg.ManifestVersion, func(operation context.Context) (bool, error) {
		directory := port.directory
		if directory == nil {
			return false, nil
		}
		gate := client.discovery.managed.Allows
		allowed, err := gate(operation, workspace)
		if err != nil || !allowed {
			return false, err
		}
		active, err := port.workspace(operation, workspace)
		if err != nil || active == nil {
			return false, err
		}
		decision, err := contract.WorkspaceGate(&active.WorkspaceRecord, workspaceScope)
		if err != nil || decision != "check_relationships" {
			return false, err
		}
		id := actor.Identity()
		principal, err := contract.EncodeIdentity(id.Issuer, id.Subject)
		if err != nil {
			return false, err
		}
		canRead, err := port.model.Check(operation, principal, workspace, directory.permission)
		if err != nil || !canRead {
			return false, err
		}
		fieldPermission := ""
		if includeName {
			if directory.zitadel == nil {
				return false, nil
			}
			fieldPermission = directory.zitadel.permission
			canReadName, err := port.model.Check(operation, principal, workspace, fieldPermission)
			if err != nil || !canReadName {
				return false, err
			}
		}
		binding := memberCursorScope(scope, memberCursorBinding{
			principal: principal, storeID: cfg.OpenFGA.StoreID, modelID: cfg.OpenFGA.ModelID,
			manifestVersion: cfg.ManifestVersion, policyVersion: runtime.policyVersion,
			permission: directory.permission, fieldPermission: fieldPermission, limit: limit,
		})
		now := time.Now().UnixMilli()
		after := memberCursor{SchemaVersion: 1, Phase: "owners", IssuedAt: now, ExpiresAt: now + memberCursorLifetime}
		if query.Cursor != "" {
			after, err = openMemberCursor(directory.cipher, binding, query.Cursor, now)
			if err != nil {
				return false, err
			}
		}
		users, next, err := port.model.DirectoryCandidates(operation, workspace, port.ownerRole, after.Phase, after.Position, limit)
		if err != nil {
			return false, err
		}
		for _, principal := range users {
			id, err := contract.DecodeIdentity(principal)
			if err != nil {
				return false, err
			}
			if id.Issuer != cfg.Issuer {
				continue
			}
			member, owner, roles, err := port.model.DirectoryMembership(operation, principal, workspace, port.ownerRole)
			if err != nil {
				return false, err
			}
			if (after.Phase == "owners" && !owner) || (after.Phase == "members" && (!member || owner)) {
				continue
			}
			entry := Member{Principal: principal, Kind: "human", DirectRoles: roles, Status: "active"}
			if directory.kind != nil {
				entry.Kind, err = directory.kind(operation, Identity(id))
				if err != nil || (entry.Kind != "human" && entry.Kind != "agent") {
					if cancelled := contract.CheckCancellation(operation); cancelled != nil {
						return false, cancelled
					}
					return false, ErrUnavailable
				}
			}
			if includeName && entry.Kind == "human" {
				entry.DisplayName, err = directory.zitadel.displayName(operation, scope, id.Subject)
				if err != nil {
					return false, err
				}
			}
			result.Items = append(result.Items, entry)
		}
		current, err := port.workspace(operation, workspace)
		if err != nil || current == nil || current.Revision != active.Revision {
			return false, err
		}
		decision, err = contract.WorkspaceGate(&current.WorkspaceRecord, workspaceScope)
		if err != nil || decision != "check_relationships" {
			return false, err
		}
		if next != "" || after.Phase == "owners" {
			after.Position = next
			if next == "" {
				after.Phase = "members"
			}
			raw, _ := json.Marshal(after)
			result.NextCursor, err = directory.cipher.Seal(binding, raw)
			if err != nil {
				return false, err
			}
		}
		return gate(operation, workspace)
	})
	if err != nil {
		return MemberPage{}, err
	}
	if !allowed {
		return MemberPage{}, ErrForbidden
	}
	return result, nil
}

type zitadelMemberDirectory struct {
	issuer, permission string
	token              func(context.Context, MembershipDirectoryScope) (string, error)
	client             *http.Client
}

var directoryCredential = regexp.MustCompile(`^[\x21-\x7e]+$`)

func (z *zitadelMemberDirectory) displayName(ctx context.Context, scope MembershipDirectoryScope, subject string) (*string, error) {
	if !tenantID.MatchString(subject) {
		return nil, ErrUnavailable
	}
	operation, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	token, err := auditflow.LoadCredential(operation, func(ctx context.Context) (string, error) {
		return z.token(ctx, scope)
	})
	if err != nil || len(token) > 4096 || !directoryCredential.MatchString(token) {
		if cancelled := contract.CheckCancellation(ctx); cancelled != nil {
			return nil, cancelled
		}
		return nil, ErrUnavailable
	}
	req, err := http.NewRequestWithContext(operation, http.MethodGet, z.issuer+"/v2/users/"+subject, nil)
	if err != nil {
		return nil, ErrUnavailable
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	resp, err := z.client.Do(req)
	if err != nil {
		if cancelled := contract.CheckCancellation(ctx); cancelled != nil {
			return nil, cancelled
		}
		return nil, ErrUnavailable
	}
	defer resp.Body.Close()
	switch resp.StatusCode {
	case http.StatusNotFound:
		return nil, nil
	case http.StatusTooManyRequests:
		return nil, contract.Throttled(resp.Header.Get("Retry-After"))
	case http.StatusOK:
	default:
		return nil, ErrUnavailable
	}
	const limit = 1 << 20
	raw, err := io.ReadAll(io.LimitReader(resp.Body, limit+1))
	var result struct {
		User struct {
			UserID  string          `json:"userId"`
			Machine json.RawMessage `json:"machine"`
			Human   *struct {
				Profile json.RawMessage `json:"profile"`
			} `json:"human"`
		} `json:"user"`
	}
	if cancelled := contract.CheckCancellation(ctx); cancelled != nil {
		return nil, cancelled
	}
	if err != nil || len(raw) > limit || !contract.ValidJSONUnicode(raw) || json.Unmarshal(raw, &result) != nil ||
		result.User.UserID != subject || result.User.Machine != nil || result.User.Human == nil {
		return nil, ErrUnavailable
	}
	var profile struct {
		DisplayName json.RawMessage `json:"displayName"`
	}
	name := ""
	if raw := result.User.Human.Profile; raw != nil &&
		(raw[0] != '{' || json.Unmarshal(raw, &profile) != nil ||
			(profile.DisplayName != nil && (profile.DisplayName[0] != '"' || json.Unmarshal(profile.DisplayName, &name) != nil || len(name) > 4096))) {
		return nil, ErrUnavailable
	}
	return &name, nil
}
