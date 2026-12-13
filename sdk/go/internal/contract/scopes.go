package contract

import (
	"regexp"
	"slices"
	"strings"
)

var scopeToken = regexp.MustCompile("^[\\x21\\x23-\\x5b\\x5d-\\x7e]{1,512}$")

func ApplicationScope(value string) bool {
	name := strings.ToLower(value)
	switch name {
	case "openid", "email", "profile", "address", "phone", "offline_access", "groups", "roles":
		return false
	}
	return scopeToken.MatchString(value) && !strings.HasPrefix(name, "urn:zitadel:")
}

// GrantedScopes parses the RFC 7662 field of the authenticated introspection
// response for this token. Requested scopes cannot substitute for this field.
func GrantedScopes(data map[string]any) ([]string, error) {
	value, present := data["scope"]
	if !present || value == "" {
		return nil, nil
	}
	s, ok := value.(string)
	if !ok || len(s) > 8192 {
		return nil, ErrUnavailable
	}
	names := strings.Split(s, " ")
	if len(names) > 256 {
		return nil, ErrUnavailable
	}
	for _, v := range names {
		if !scopeToken.MatchString(v) {
			return nil, ErrUnavailable
		}
	}
	slices.Sort(names)
	return slices.Compact(names), nil
}
