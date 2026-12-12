package contract

import (
	"bytes"
	"encoding/json"
	"regexp"
	"strconv"
	"strings"
)

const v06SafeInteger int64 = 9007199254740991

type V06Scope struct {
	ProductID   string `json:"productId"`
	Environment string `json:"environment"`
	WorkspaceID string `json:"workspaceId,omitempty"`
}

type V06Reference struct {
	FormatVersion int      `json:"formatVersion"`
	Kind          string   `json:"kind"`
	Scope         V06Scope `json:"scope"`
	ID            string   `json:"id"`
}

type V06Selection struct {
	Kind     string   `json:"kind"`
	Scope    V06Scope `json:"scope"`
	ID       string   `json:"id"`
	Revision int64    `json:"revision"`
}

type V06Header struct {
	V06Reference
	Revision int64 `json:"revision"`
}

func (h V06Header) RecordHeader() V06Header { return h }

type V06Record interface {
	RecordHeader() V06Header
}

type V06Client struct {
	V06Header
	Issuer           string `json:"issuer"`
	ProviderClientID string `json:"providerClientId"`
	Audience         string `json:"audience"`
	State            string `json:"state"`
}

type V06FamilyGenerations struct {
	Product       int64 `json:"product"`
	Client        int64 `json:"client"`
	Principal     int64 `json:"principal"`
	SessionFamily int64 `json:"sessionFamily"`
}

type V06SessionFamily struct {
	V06Header
	Issuer          string               `json:"issuer"`
	Principal       V06Reference         `json:"principal"`
	Client          V06Reference         `json:"client"`
	AuthenticatedAt int64                `json:"authenticatedAt"`
	StartedAt       int64                `json:"startedAt"`
	ExpiresAt       int64                `json:"expiresAt"`
	Generations     V06FamilyGenerations `json:"generations"`
}

type V06Credential struct {
	V06Header
	Agent   V06Reference `json:"agent"`
	Issuer  string       `json:"issuer"`
	Subject string       `json:"subject"`
	State   string       `json:"state"`
}

type V06Execution struct {
	V06Header
	Client        V06Reference  `json:"client"`
	Executor      V06Reference  `json:"executor"`
	Authority     V06Reference  `json:"authority"`
	BindingDigest string        `json:"bindingDigest"`
	ExpiresAt     int64         `json:"expiresAt"`
	Mode          string        `json:"mode"`
	Grant         *V06Reference `json:"grant,omitempty"`
	Initiator     *V06Reference `json:"initiator,omitempty"`
	Instruction   *V06Reference `json:"instruction,omitempty"`
}

type V06MembershipGeneration struct {
	V06Header
	Principal  V06Reference `json:"principal"`
	Generation int64        `json:"generation"`
	State      string       `json:"state"`
}

type V06Policy struct {
	V06Header
	ModelID        string `json:"modelId"`
	ManifestDigest string `json:"manifestDigest"`
	ModelDigest    string `json:"modelDigest"`
	Provenance     string `json:"provenance"`
}

var v06ProviderClientPattern = regexp.MustCompile(`^[A-Za-z0-9_-]+(@[A-Za-z0-9_-]+)?$`)
var v06DigestPattern = regexp.MustCompile(`^[a-f0-9]{64}$`)
var v06HeaderFields = []string{"formatVersion", "kind", "scope", "id", "revision"}

func v06String(value any) string {
	text, _ := value.(string)
	return text
}

func v06Text(value any, max int) bool {
	text := v06String(value)
	return len(text) > 0 && len(text) <= max && !strings.ContainsRune(text, 0)
}

func v06Scope(value any, workspace string) (V06Scope, bool) {
	empty := V06Scope{}
	fields := []string{"productId", "environment"}
	var optional []string
	switch workspace {
	case "required":
		fields = append(fields, "workspaceId")
	case "optional":
		optional = []string{"workspaceId"}
	}
	obj, ok := auditFields(value, fields, optional)
	if !ok {
		return empty, false
	}
	scope := V06Scope{
		ProductID:   v06String(obj["productId"]),
		Environment: v06String(obj["environment"]),
		WorkspaceID: v06String(obj["workspaceId"]),
	}
	_, hasWorkspace := obj["workspaceId"]
	return scope, intentID(scope.ProductID, 64, false) && intentID(scope.Environment, 64, false) &&
		(!hasWorkspace || intentID(scope.WorkspaceID, 128, false))
}

func v06Reference(value any, scope V06Scope, workspace bool, kinds ...string) (V06Reference, bool) {
	empty := V06Reference{}
	obj, ok := auditFields(value, []string{"formatVersion", "kind", "scope", "id"}, nil)
	if !ok || obj["formatVersion"] != int64(1) {
		return empty, false
	}
	scopeRule := "required"
	if !workspace {
		scopeRule = "absent"
		scope.WorkspaceID = ""
	}
	actual, ok := v06Scope(obj["scope"], scopeRule)
	if !ok || actual != scope {
		return empty, false
	}
	kind, id := v06String(obj["kind"]), v06String(obj["id"])
	for _, allowed := range kinds {
		if kind != allowed {
			continue
		}
		ref := V06Reference{FormatVersion: 1, Kind: kind, Scope: actual, ID: id}
		if kind == "human" {
			_, err := DecodeIdentity(id)
			return ref, err == nil
		}
		return ref, intentID(id, 128, false)
	}
	return empty, false
}

func v06Fields(body map[string]any, required ...string) bool {
	keys := make([]string, 0, len(v06HeaderFields)+len(required))
	keys = append(keys, v06HeaderFields...)
	keys = append(keys, required...)
	_, ok := auditFields(body, keys, nil)
	return ok
}

func validV06SessionFamily(body map[string]any, scope V06Scope) bool {
	if !v06Fields(body, "issuer", "principal", "client", "authenticatedAt", "startedAt", "expiresAt", "generations") ||
		!v06Text(body["issuer"], 2048) {
		return false
	}
	principal, principalOK := v06Reference(body["principal"], scope, false, "human")
	identity, err := DecodeIdentity(principal.ID)
	_, clientOK := v06Reference(body["client"], scope, false, "client")
	authenticatedAt, authOK := body["authenticatedAt"].(int64)
	startedAt, startOK := body["startedAt"].(int64)
	expiresAt, expiryOK := body["expiresAt"].(int64)
	generations, generationsOK := auditFields(body["generations"], []string{"product", "client", "principal", "sessionFamily"}, nil)
	if !principalOK || err != nil || identity.Issuer != body["issuer"] || !clientOK ||
		!authOK || authenticatedAt < 0 || !startOK || startedAt < authenticatedAt ||
		!expiryOK || expiresAt <= startedAt || !generationsOK {
		return false
	}
	for _, generation := range generations {
		value, ok := generation.(int64)
		if !ok || value < 0 {
			return false
		}
	}
	return true
}

func validV06Execution(body map[string]any, scope V06Scope) bool {
	fields := []string{"client", "executor", "authority", "bindingDigest", "expiresAt", "mode"}
	switch body["mode"] {
	case "independent":
	case "delegated":
		fields = append(fields, "grant")
		if _, ok := v06Reference(body["grant"], scope, true, "grant"); !ok {
			return false
		}
	case "instructed":
		fields = append(fields, "initiator", "instruction")
		_, initiatorOK := v06Reference(body["initiator"], scope, false, "human", "agent")
		_, instructionOK := v06Reference(body["instruction"], scope, true, "instruction")
		if !initiatorOK || !instructionOK {
			return false
		}
	default:
		return false
	}
	executor, executorOK := v06Reference(body["executor"], scope, false, "human", "agent")
	authority, authorityOK := v06Reference(body["authority"], scope, false, "human", "agent")
	_, clientOK := v06Reference(body["client"], scope, false, "client")
	sameAuthority := executor == authority
	expiresAt, expiryOK := body["expiresAt"].(int64)
	return v06Fields(body, fields...) && executorOK && authorityOK && clientOK &&
		sameAuthority != (body["mode"] == "delegated") && expiryOK && expiresAt > 0 &&
		v06DigestPattern.MatchString(v06String(body["bindingDigest"]))
}

func v06RecordTarget(body map[string]any, kind string, scope V06Scope) V06Record {
	switch kind {
	case "client":
		state := body["state"]
		if v06Fields(body, "issuer", "providerClientId", "audience", "state") &&
			v06Text(body["issuer"], 2048) && v06Text(body["audience"], 2048) &&
			v06Text(body["providerClientId"], 128) && v06ProviderClientPattern.MatchString(v06String(body["providerClientId"])) &&
			(state == "active" || state == "disabled") {
			return &V06Client{}
		}
	case "session_family":
		if validV06SessionFamily(body, scope) {
			return &V06SessionFamily{}
		}
	case "credential":
		_, agentOK := v06Reference(body["agent"], scope, false, "agent")
		state := body["state"]
		if v06Fields(body, "agent", "issuer", "subject", "state") && agentOK &&
			v06Text(body["issuer"], 2048) && v06Text(body["subject"], 1024) &&
			(state == "active" || state == "revoked") {
			return &V06Credential{}
		}
	case "execution":
		if validV06Execution(body, scope) {
			return &V06Execution{}
		}
	case "membership_generation":
		_, principalOK := v06Reference(body["principal"], scope, false, "human", "agent")
		generation, generationOK := body["generation"].(int64)
		state := body["state"]
		if v06Fields(body, "principal", "generation", "state") && principalOK &&
			generationOK && generation > 0 && (state == "active" || state == "removed") {
			return &V06MembershipGeneration{}
		}
	case "policy":
		provenance := body["provenance"]
		if v06Fields(body, "modelId", "manifestDigest", "modelDigest", "provenance") &&
			intentID(v06String(body["modelId"]), 128, false) &&
			v06DigestPattern.MatchString(v06String(body["manifestDigest"])) &&
			v06DigestPattern.MatchString(v06String(body["modelDigest"])) &&
			(provenance == "product_default" || (provenance == "workspace_override" && scope.WorkspaceID != "")) {
			return &V06Policy{}
		}
	}
	return nil
}

// ParseV06Record verifies shape, selection and revision. It establishes no
// identity, grant or current storage state. Selection is trusted context.
func ParseV06Record(raw []byte, expected V06Selection) (V06Record, error) {
	if len(raw) > 256*1024 || !ValidJSONUnicode(raw) || !json.Valid(raw) ||
		expected.Revision < 1 || expected.Revision > v06SafeInteger {
		return nil, ErrInvalidArgument
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	decoded, err := readV06JSON(decoder, 0)
	body, ok := decoded.(map[string]any)
	if err != nil || !ok || body["formatVersion"] != int64(1) {
		return nil, ErrInvalidArgument
	}
	kind, revision := v06String(body["kind"]), body["revision"]
	if kind != expected.Kind || !intentID(v06String(body["id"]), 128, false) || body["id"] != expected.ID {
		return nil, ErrInvalidArgument
	}
	workspace := "absent"
	switch kind {
	case "execution", "membership_generation":
		workspace = "required"
	case "policy":
		workspace = "optional"
	}
	scope, ok := v06Scope(body["scope"], workspace)
	number, revisionOK := revision.(int64)
	if !ok || scope != expected.Scope || !revisionOK || number < 1 {
		return nil, ErrInvalidArgument
	}
	record := v06RecordTarget(body, kind, scope)
	if record == nil || json.Unmarshal(raw, record) != nil {
		return nil, ErrInvalidArgument
	}
	if number != expected.Revision {
		return nil, ErrConflict
	}
	return record, nil
}

// The token stream retains exact numeric spellings and detects duplicate keys
// before ordinary JSON struct decoding can collapse or round them.
func readV06JSON(decoder *json.Decoder, depth int) (any, error) {
	token, err := decoder.Token()
	if err != nil {
		return nil, ErrInvalidArgument
	}
	switch token {
	case json.Delim('{'):
		if depth >= 32 {
			return nil, ErrInvalidArgument
		}
		obj := make(map[string]any)
		for decoder.More() {
			key, err := decoder.Token()
			if err != nil {
				return nil, ErrInvalidArgument
			}
			name, ok := key.(string)
			if _, exists := obj[name]; !ok || exists {
				return nil, ErrInvalidArgument
			}
			value, err := readV06JSON(decoder, depth+1)
			if err != nil {
				return nil, err
			}
			obj[name] = value
		}
		if _, err := decoder.Token(); err != nil {
			return nil, ErrInvalidArgument
		}
		return obj, nil
	case json.Delim('['):
		// No v0.6 record field uses arrays.
		return nil, ErrInvalidArgument
	}
	if number, ok := token.(json.Number); ok {
		value, err := number.Int64()
		if err != nil || value < -v06SafeInteger || value > v06SafeInteger || strconv.FormatInt(value, 10) != number.String() {
			return nil, ErrInvalidArgument
		}
		return value, nil
	}
	return token, nil
}
