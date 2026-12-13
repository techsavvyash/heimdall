package configuration

import (
	"encoding/json"
	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
	"math"
	"regexp"
	"strings"
	"unicode/utf8"
)

var slug = regexp.MustCompile(`^[a-z][a-z0-9_-]*$`)
var role = regexp.MustCompile(`^[a-z][a-z0-9_]*$`)
var permission = regexp.MustCompile(`^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*$`)
var token = regexp.MustCompile(`^[A-Za-z0-9_-]+$`)
var redirect = regexp.MustCompile(`^https?://[^/]+/`)

func text(v any, max int, pattern *regexp.Regexp) bool {
	s, ok := v.(string)
	return ok && utf8.ValidString(s) && utf8.RuneCountInString(s) > 0 && utf8.RuneCountInString(s) <= max && (pattern == nil || pattern.MatchString(s))
}
func fields(v any, required, optional []string) (map[string]any, bool) {
	m, ok := v.(map[string]any)
	if !ok {
		return nil, false
	}
	allowed := map[string]bool{}
	for _, k := range required {
		allowed[k] = true
		if _, exists := m[k]; !exists {
			return nil, false
		}
	}
	for _, k := range optional {
		allowed[k] = true
	}
	for k := range m {
		if !allowed[k] {
			return nil, false
		}
	}
	return m, true
}
func version(v any) bool {
	n, ok := v.(float64)
	return ok && n >= 1 && n <= 2147483647 && math.Trunc(n) == n
}
func profile(m map[string]any) (string, bool) {
	v, exists := m["transportProfile"]
	if !exists {
		return "production", true
	}
	s, ok := v.(string)
	return s, ok && (s == "production" || s == "loopback")
}
func list(v any, min, max int, check func(any) bool) bool {
	a, ok := v.([]any)
	if !ok || len(a) < min || len(a) > max {
		return false
	}
	seen := map[string]bool{}
	for _, v := range a {
		if !check(v) {
			return false
		}
		s := v.(string)
		if seen[s] {
			return false
		}
		seen[s] = true
	}
	return true
}
func entries(v any, min, max int, pattern *regexp.Regexp) (map[string]any, bool) {
	m, ok := v.(map[string]any)
	if !ok || len(m) < min || len(m) > max {
		return nil, false
	}
	for k := range m {
		if !text(k, 64, pattern) {
			return nil, false
		}
	}
	return m, true
}
func endpoint(v any, p string) bool {
	return text(v, 2048, nil) && contract.ValidateEndpoint(v.(string), p) == nil
}
func ValidateDeploymentShape(value any) error {
	c, ok := fields(value, []string{"schemaVersion", "productId", "environment", "issuer", "audience", "clientId", "zitadelProjectId", "clientKey", "manifestVersion", "openfga"}, []string{"transportProfile"})
	if !ok || c["schemaVersion"] != float64(1) {
		return contract.ErrInvalidArgument
	}
	for _, k := range []string{"productId", "environment", "clientKey"} {
		if !text(c[k], 64, slug) {
			return contract.ErrInvalidArgument
		}
	}
	clientID, ok := c["clientId"].(string)
	if !ok || !contract.ValidClientID(clientID) || !text(c["zitadelProjectId"], 128, token) {
		return contract.ErrInvalidArgument
	}
	p, ok := profile(c)
	if !ok || !text(c["audience"], 2048, nil) || !version(c["manifestVersion"]) || !endpoint(c["issuer"], p) {
		return contract.ErrInvalidArgument
	}
	f, ok := fields(c["openfga"], []string{"url", "storeId", "modelId"}, []string{"privateHttpOrigin"})
	if !ok || !text(f["url"], 2048, nil) || !text(f["storeId"], 128, token) || !text(f["modelId"], 128, token) {
		return contract.ErrInvalidArgument
	}
	origin := ""
	if raw, exists := f["privateHttpOrigin"]; exists {
		if !text(raw, 2048, nil) {
			return contract.ErrInvalidArgument
		}
		origin = raw.(string)
	}
	if contract.ValidateOpenFGAEndpoint(f["url"].(string), p, origin) != nil {
		return contract.ErrInvalidArgument
	}

	return nil
}
func ValidateManifestShape(value any) error {
	m, ok := fields(value, []string{"schemaVersion", "productId", "version", "clients", "permissions", "roles", "ownerRole", "delegation"}, []string{"resources", "multipleOwners", "workspaceRoleControls", "rolePolicy"})
	if !ok || m["schemaVersion"] != float64(1) || !text(m["productId"], 64, slug) || !version(m["version"]) || !text(m["ownerRole"], 64, role) {
		return contract.ErrInvalidArgument
	}
	if value, present := m["multipleOwners"]; present {
		if _, valid := value.(bool); !valid {
			return contract.ErrInvalidArgument
		}
	}
	clients, ok := entries(m["clients"], 1, 32, slug)
	if !ok {
		return contract.ErrInvalidArgument
	}
	for _, v := range clients {
		c, ok := fields(v, []string{"redirectUris"}, []string{"transportProfile"})
		if !ok {
			return contract.ErrInvalidArgument
		}
		p, ok := profile(c)
		if !ok || !list(c["redirectUris"], 1, 32, func(v any) bool { return endpoint(v, p) && redirect.MatchString(v.(string)) }) {
			return contract.ErrInvalidArgument
		}
	}
	checkPermission := func(v any) bool { return text(v, 128, permission) }
	if !list(m["permissions"], 1, 256, checkPermission) {
		return contract.ErrInvalidArgument
	}
	roles, ok := entries(m["roles"], 1, 128, role)
	if !ok {
		return contract.ErrInvalidArgument
	}
	for _, v := range roles {
		if !list(v, 0, 256, checkPermission) {
			return contract.ErrInvalidArgument
		}
	}
	delegation, ok := entries(m["delegation"], 0, 128, role)
	if !ok {
		return contract.ErrInvalidArgument
	}
	for _, v := range delegation {
		if !list(v, 0, 128, func(v any) bool { return text(v, 64, role) }) {
			return contract.ErrInvalidArgument
		}
	}
	if !validRolePolicy(m, checkPermission) {
		return contract.ErrInvalidArgument
	}
	if resources, exists := m["resources"]; exists && !validResourceDefinitions(resources) {
		return contract.ErrInvalidArgument
	}

	return nil
}

func validRolePolicy(m map[string]any, checkPermission func(any) bool) bool {
	if raw, exists := m["workspaceRoleControls"]; exists {
		controls, ok := fields(raw, []string{"editPredefined"}, []string{"customRoles", "protectedPermissions"})
		if !ok {
			return false
		}
		if _, ok := controls["editPredefined"].(bool); !ok {
			return false
		}
		if p, ok := controls["protectedPermissions"]; ok && !list(p, 0, 256, checkPermission) {
			return false
		}
		if raw, exists := controls["customRoles"]; exists {
			custom, ok := fields(raw, []string{"enabled"}, []string{"allowedPermissions", "assignmentRoles"})
			if !ok {
				return false
			}
			if _, ok := custom["enabled"].(bool); !ok {
				return false
			}
			if p, ok := custom["allowedPermissions"]; ok && !list(p, 0, contract.MaxCustomPermissions, checkPermission) {
				return false
			}
			if r, ok := custom["assignmentRoles"]; ok && !list(r, 0, 128, func(v any) bool { return text(v, 64, role) }) {
				return false
			}
		}
	}
	if raw, exists := m["rolePolicy"]; exists {
		policies, ok := entries(raw, 0, 128, role)
		if !ok {
			return false
		}
		for _, raw := range policies {
			rules, ok := raw.(map[string]any)
			if !ok || len(rules) > 256 {
				return false
			}
			for name, value := range rules {
				if !checkPermission(name) {
					return false
				}
				if value == "required" || value == "forbidden" {
					continue
				}
				rule, ok := fields(value, []string{"adjustable", "default"}, nil)
				if !ok || rule["adjustable"] != true {
					return false
				}
				if _, ok := rule["default"].(bool); !ok {
					return false
				}
			}
		}
	}
	return true
}

func validResourceDefinitions(value any) bool {
	resources, ok := entries(value, 1, 16, role)
	if !ok {
		return false
	}
	for name, value := range resources {
		definition, ok := fields(value, []string{"relations", "permissions"}, nil)
		if !ok || !text(name, 48, role) {
			return false
		}
		relations, ok := entries(definition["relations"], 0, 32, role)
		if !ok {
			return false
		}
		for _, value := range relations {
			relation, ok := fields(value, []string{"kind", "manage"}, nil)
			if !ok || (relation["kind"] != "user" && relation["kind"] != "workspace_members") || !text(relation["manage"], 64, role) {
				return false
			}
		}
		permissions, ok := entries(definition["permissions"], 1, 32, role)
		if !ok {
			return false
		}
		for _, value := range permissions {
			alternatives, ok := value.([]any)
			if !ok || len(alternatives) < 1 || len(alternatives) > 16 {
				return false
			}
			for _, terms := range alternatives {
				if !list(terms, 1, 8, func(term any) bool {
					raw, ok := term.(string)
					if !ok {
						return false
					}
					if name, ok := strings.CutPrefix(raw, "relation:"); ok {
						return text(name, 64, role)
					}
					name, ok := strings.CutPrefix(raw, "workspace:")
					return ok && text(name, 128, permission)
				}) {
					return false
				}
			}
		}
	}
	return true
}

type Config struct {
	SchemaVersion    int    `json:"schemaVersion"`
	ProductID        string `json:"productId"`
	Environment      string `json:"environment"`
	Issuer           string `json:"issuer"`
	Audience         string `json:"audience"`
	ClientID         string `json:"clientId"`
	ZitadelProjectID string `json:"zitadelProjectId"`
	ClientKey        string `json:"clientKey"`
	ManifestVersion  int    `json:"manifestVersion"`
	OpenFGA          struct {
		URL               string `json:"url"`
		StoreID           string `json:"storeId"`
		ModelID           string `json:"modelId"`
		PrivateHTTPOrigin string `json:"privateHttpOrigin,omitempty"`
	} `json:"openfga"`
	TransportProfile string `json:"transportProfile,omitempty"`
}
type Deployment struct {
	config   Config
	manifest contract.Manifest
	artifact contract.TenantModel
}

func (d *Deployment) Config() Config { return d.config }

// Values containing maps/slices are detached copies, never mutable access to the binding.
func (d *Deployment) Manifest() contract.Manifest {
	raw, _ := json.Marshal(d.manifest)
	var result contract.Manifest
	_ = json.Unmarshal(raw, &result)
	return result
}
func (d *Deployment) Artifact() contract.TenantModel {
	raw, _ := json.Marshal(d.artifact)
	var result contract.TenantModel
	_ = json.Unmarshal(raw, &result)
	return result
}
func ParseManifest(raw []byte) (contract.Manifest, error) {
	var manifest contract.Manifest
	if err := parseJSON(raw, ValidateManifestShape, &manifest); err != nil {
		return contract.Manifest{}, err
	}
	return manifest, nil
}

func parseJSON(raw []byte, validate func(any) error, target any) error {
	var decoded any
	if len(raw) > 1048576 || !contract.ValidJSONUnicode(raw) || json.Unmarshal(raw, &decoded) != nil || validate(decoded) != nil {
		return contract.ErrInvalidArgument
	}
	// Normalize numeric JSON values before decoding integer fields (1e0 is integer 1).
	canonical, _ := json.Marshal(decoded)
	if json.Unmarshal(canonical, target) != nil {
		return contract.ErrInvalidArgument
	}
	return nil
}

func Parse(configJSON, manifestJSON []byte) (*Deployment, error) {
	var config Config
	if err := parseJSON(configJSON, ValidateDeploymentShape, &config); err != nil {
		return nil, err
	}
	manifest, err := ParseManifest(manifestJSON)
	if err != nil {
		return nil, err
	}
	binding := contract.Binding{ProductID: config.ProductID, ManifestVersion: config.ManifestVersion, ClientKey: config.ClientKey, TransportProfile: config.TransportProfile}
	artifact, err := contract.CompileTenantModel(manifest, binding)
	if err != nil {
		return nil, err
	}
	return &Deployment{config, manifest, artifact}, nil
}
