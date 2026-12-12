package heimdall

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"os"
	"testing"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

func TestMemberDirectoryCursor(t *testing.T) {
	raw, err := os.ReadFile("../../contracts/fixtures/membership-directory-cursor-v1.json")
	if err != nil {
		t.Fatal(err)
	}
	var f struct {
		Scope   MembershipDirectoryScope
		Binding struct {
			Principal, StoreID, ModelID, PolicyVersion, Permission, FieldPermission string
			ManifestVersion, Limit                                                  int
		}
		RecordKey, Token, Key string
		Payload               memberCursor
		Now                   int64
	}
	if err := json.Unmarshal(raw, &f); err != nil {
		t.Fatal(err)
	}
	key, err := base64.RawURLEncoding.DecodeString(f.Key)
	if err != nil {
		t.Fatal(err)
	}
	cipher, err := contract.NewRecordCipher("current", map[string][]byte{"directory": key, "current": make([]byte, 32)})
	if err != nil {
		t.Fatal(err)
	}
	input := memberCursorBinding{
		principal: f.Binding.Principal, storeID: f.Binding.StoreID, modelID: f.Binding.ModelID,
		manifestVersion: f.Binding.ManifestVersion, policyVersion: f.Binding.PolicyVersion,
		permission: f.Binding.Permission, fieldPermission: f.Binding.FieldPermission, limit: f.Binding.Limit,
	}
	binding := memberCursorScope(f.Scope, input)
	if binding.RecordKey != f.RecordKey {
		t.Fatal("unexpected portable cursor binding")
	}
	payload, err := openMemberCursor(cipher, binding, f.Token, f.Now)
	if err != nil || payload != f.Payload {
		t.Fatal("unexpected portable cursor payload", err)
	}
	refuse := func(binding contract.RecordScope, now int64) {
		t.Helper()
		if _, err := openMemberCursor(cipher, binding, f.Token, now); !errors.Is(err, ErrInvalidArgument) {
			t.Fatal("unexpected cursor acceptance", err)
		}
	}
	refuse(binding, f.Now+1)
	refuse(binding, f.Payload.IssuedAt-1)
	for _, other := range []MembershipDirectoryScope{
		{"other", f.Scope.Environment, f.Scope.WorkspaceID},
		{f.Scope.ProductID, "other", f.Scope.WorkspaceID},
		{f.Scope.ProductID, f.Scope.Environment, "other"},
	} {
		refuse(memberCursorScope(other, input), f.Now)
	}
	other := input
	other.modelID = "other"
	refuse(memberCursorScope(f.Scope, other), f.Now)
	other = input
	other.storeID = "other"
	refuse(memberCursorScope(f.Scope, other), f.Now)
	other = input
	other.manifestVersion++
	refuse(memberCursorScope(f.Scope, other), f.Now)
}
