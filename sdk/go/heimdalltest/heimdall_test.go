package heimdalltest_test

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"reflect"
	"slices"
	"testing"
	"time"

	heimdall "github.com/techsavvyash/heimdall/sdk/go"
	"github.com/techsavvyash/heimdall/sdk/go/heimdalltest"
)

type fixture struct {
	Manifest                           json.RawMessage
	Issuer, Environment, PolicyVersion string
	StartAt, IdentityFreshnessMs       int64
	ClientPolicies                     []heimdall.ClientPolicy
	Identities                         []heimdalltest.IdentityFixture
	Members                            []heimdalltest.Membership
	Requested                          []string
	Decisions                          []struct {
		Name, Label, WorkspaceID string
		Roles, Allowed           []string
	}
	Boundaries []struct {
		Name, Label, Outcome string
		OffsetMs             int64
	}
	Failures []struct {
		Dependency             heimdalltest.Dependency
		Code                   string
		AuthenticationAffected bool
	}
}

func loadFixture(t *testing.T) fixture {
	t.Helper()
	raw, err := os.ReadFile("../../../contracts/fixtures/testing-sdk-v1.json")
	if err != nil {
		t.Fatal(err)
	}
	var f fixture
	if err := json.Unmarshal(raw, &f); err != nil {
		t.Fatal(err)
	}
	return f
}

func (f fixture) options(clock func() time.Time) heimdalltest.Options {
	return heimdalltest.Options{
		Issuer: f.Issuer, Environment: f.Environment, PolicyVersion: f.PolicyVersion, Clock: clock,
		IdentityFreshnessMs: &f.IdentityFreshnessMs, ClientPolicies: f.ClientPolicies,
		Identities: f.Identities, Members: f.Members,
	}
}

func (f fixture) setup(t *testing.T) (*heimdalltest.Heimdall, func(int64)) {
	t.Helper()
	now := f.StartAt
	h, err := heimdalltest.New(f.Manifest, f.options(func() time.Time { return time.UnixMilli(now) }))
	if err != nil {
		t.Fatal(err)
	}
	return h, func(offset int64) { now = f.StartAt + offset }
}

func authenticate(t *testing.T, fake *heimdalltest.Heimdall, label string) *heimdall.Principal {
	t.Helper()
	principal, err := fake.Authenticate(t.Context(), label)
	if err != nil {
		t.Fatal(err)
	}
	return principal
}

func requireCode(t *testing.T, err error, code string) {
	t.Helper()
	var failure *heimdall.Error
	if !errors.As(err, &failure) || string(failure.Code) != code {
		t.Fatalf("expected %s, got %v", code, err)
	}
}

func TestTestingSDKDecisions(t *testing.T) {
	f := loadFixture(t)
	for _, scenario := range f.Decisions {
		t.Run(scenario.Name, func(t *testing.T) {
			fake, _ := f.setup(t)
			actor := authenticate(t, fake, scenario.Label)
			ctx := t.Context()
			product, environment, policy := actor.Scope()
			if actor.Identity().Issuer != f.Issuer || actor.Kind() != "human" || product != "documents" ||
				environment != f.Environment || policy != f.PolicyVersion || actor.ValidatedAt() != f.StartAt {
				t.Fatal("incorrect actor evidence")
			}
			workspace := fake.Tenant(scenario.WorkspaceID)
			roles, err := workspace.Roles(ctx, actor)
			if err != nil || !reflect.DeepEqual(roles, scenario.Roles) {
				t.Fatalf("roles = %v, %v", roles, err)
			}
			permissions, err := workspace.Permissions(ctx, actor)
			if err != nil || !reflect.DeepEqual(permissions, scenario.Allowed) {
				t.Fatalf("permissions = %v, %v", permissions, err)
			}
			empty, err := workspace.CheckPermissions(ctx, actor, nil)
			if err != nil || empty == nil || len(empty) != 0 {
				t.Fatalf("empty snapshot = %v, %v", empty, err)
			}
			decisions, err := workspace.CheckPermissions(ctx, actor, f.Requested)
			if err != nil || len(decisions) != len(f.Requested) {
				t.Fatalf("snapshot = %v, %v", decisions, err)
			}
			for i, permission := range f.Requested {
				want := slices.Contains(scenario.Allowed, permission)
				if decisions[i].Permission != permission || decisions[i].Allowed != want {
					t.Fatalf("wrong decision at %d: %v", i, decisions[i])
				}
				if allowed, err := workspace.Can(ctx, actor, permission); err != nil || allowed != want {
					t.Fatalf("can %s = %t, %v", permission, allowed, err)
				}
				err := workspace.Require(ctx, actor, permission)
				if want && err != nil || !want && !errors.Is(err, heimdall.ErrForbidden) {
					t.Fatalf("require %s = %v", permission, err)
				}
			}
		})
	}
}

func TestTestingSDKExactClockBoundaries(t *testing.T) {
	f := loadFixture(t)
	for _, boundary := range f.Boundaries {
		t.Run(boundary.Name, func(t *testing.T) {
			fake, at := f.setup(t)
			actor := authenticate(t, fake, boundary.Label)
			at(boundary.OffsetMs)
			ctx := t.Context()
			workspace := fake.Tenant("north")
			allowed, err := workspace.Can(ctx, actor, "document.read")
			if boundary.Outcome == "allowed" {
				if err != nil || !allowed {
					t.Fatalf("can = %t, %v", allowed, err)
				}
				return
			}
			if allowed {
				t.Fatal("failed decision returned allowed")
			}
			requireCode(t, err, boundary.Outcome)
			fresh, err := fake.Authenticate(ctx, boundary.Label)
			if boundary.Outcome == "unauthenticated" {
				requireCode(t, err, "unauthenticated")
				if fresh != nil {
					t.Fatal("expired authentication released a principal")
				}
			} else {
				if err != nil {
					t.Fatal(err)
				}
				if allowed, err := workspace.Can(ctx, fresh, "document.read"); err != nil || !allowed {
					t.Fatalf("can with fresh principal = %t, %v", allowed, err)
				}
			}
		})
	}
}

func TestTestingSDKDependencyFailures(t *testing.T) {
	f := loadFixture(t)
	for _, failure := range f.Failures {
		t.Run(string(failure.Dependency), func(t *testing.T) {
			fake, _ := f.setup(t)
			actor := authenticate(t, fake, "reader")
			ctx := t.Context()
			workspace := fake.Tenant("north")
			if err := fake.SetFailure(failure.Dependency, true); err != nil {
				t.Fatal(err)
			}
			fresh, err := fake.Authenticate(ctx, "reader")
			if failure.AuthenticationAffected {
				requireCode(t, err, failure.Code)
				if fresh != nil {
					t.Fatal("failed authentication released a principal")
				}
			} else if err != nil || fresh == nil {
				t.Fatalf("authentication = %v, %v", fresh, err)
			}
			allowed, err := workspace.Can(ctx, actor, "document.read")
			requireCode(t, err, failure.Code)
			requireCode(t, workspace.Require(ctx, actor, "document.read"), failure.Code)
			roles, err := workspace.Roles(ctx, actor)
			requireCode(t, err, failure.Code)
			permissions, err := workspace.Permissions(ctx, actor)
			requireCode(t, err, failure.Code)
			snapshot, err := workspace.CheckPermissions(ctx, actor, f.Requested)
			requireCode(t, err, failure.Code)
			if allowed || roles != nil || permissions != nil || snapshot != nil {
				t.Fatal("failure released a result")
			}
			if err := fake.SetFailure(failure.Dependency, false); err != nil {
				t.Fatal(err)
			}
			if err := workspace.Require(ctx, actor, "document.read"); err != nil {
				t.Fatal(err)
			}
		})
	}
}

func TestTestingSDKScopedAuthorityAndInvalidCalls(t *testing.T) {
	f := loadFixture(t)
	fake, _ := f.setup(t)
	sibling, _ := f.setup(t)
	actor := authenticate(t, fake, "reader")
	siblingActor := authenticate(t, sibling, "reader")
	f.Members[0].Roles[0] = "owner"
	f.Identities[0].ExpiresAt = f.StartAt
	authenticate(t, fake, "reader")

	ctx := t.Context()
	workspace := fake.Tenant("north")
	roles, err := workspace.Roles(ctx, actor)
	if err != nil || !slices.Equal(roles, []string{"reader"}) {
		t.Fatalf("roles changed after mutation of seed data: %v, %v", roles, err)
	}
	for _, other := range []*heimdall.Principal{siblingActor, {}, nil} {
		requireCode(t, workspace.Require(ctx, other, "document.read"), "unauthenticated")
	}
	_, err = fake.Authenticate(ctx, "unknown")
	requireCode(t, err, "unauthenticated")
	requireCode(t, workspace.Require(ctx, actor, "document.unknown"), "invalid_argument")
	requireCode(t, fake.Tenant("north/south").Require(ctx, actor, "document.read"), "invalid_argument")
	_, err = workspace.CheckPermissions(ctx, actor, []string{"document.read", "document.read"})
	requireCode(t, err, "invalid_argument")
	requireCode(t, fake.SetFailure("unknown", true), "invalid_argument")
	cancelled, cancel := context.WithCancel(ctx)
	cancel()
	deadline, cancel := context.WithDeadline(ctx, time.Now().Add(-time.Second))
	defer cancel()
	for _, stopped := range []struct {
		ctx  context.Context
		code string
	}{{cancelled, "cancelled"}, {deadline, "deadline_exceeded"}} {
		_, err := fake.Authenticate(stopped.ctx, "reader")
		requireCode(t, err, stopped.code)
		requireCode(t, workspace.Require(stopped.ctx, actor, "document.read"), stopped.code)
	}
	if err := fake.SetFailure(heimdalltest.Authorization, true); err != nil {
		t.Fatal(err)
	}
	if err := sibling.Tenant("north").Require(ctx, siblingActor, "document.read"); err != nil {
		t.Fatal(err)
	}
}

func TestTestingSDKRejectsUnsupportedPoliciesAndOperations(t *testing.T) {
	f := loadFixture(t)
	fake, _ := f.setup(t)
	if resource, err := fake.Tenant("north").Resource("document", "doc-1"); resource != nil || !errors.Is(err, heimdalltest.ErrUnsupported) {
		t.Fatalf("resource = %v, %v", resource, err)
	}
	options := f.options(func() time.Time { return time.UnixMilli(f.StartAt) })
	for key, value := range map[string]json.RawMessage{
		"resources":             json.RawMessage(`{"document":{"relations":{},"permissions":{"read":[["workspace:document.read"]]}}}`),
		"workspaceRoleControls": json.RawMessage(`{"editPredefined":true}`),
	} {
		var manifest map[string]json.RawMessage
		if err := json.Unmarshal(f.Manifest, &manifest); err != nil {
			t.Fatal(err)
		}
		manifest[key] = value
		raw, err := json.Marshal(manifest)
		if err != nil {
			t.Fatal(err)
		}
		if h, err := heimdalltest.New(raw, options); h != nil || !errors.Is(err, heimdalltest.ErrUnsupported) {
			t.Fatalf("%s produced %v, %v", key, h, err)
		}
	}
	options.ClientPolicies[0].Modes = []string{"independent", "delegated"}
	if h, err := heimdalltest.New(f.Manifest, options); h != nil || !errors.Is(err, heimdalltest.ErrUnsupported) {
		t.Fatalf("delegation produced %v, %v", h, err)
	}
}

type authorizer interface {
	Require(context.Context, *heimdall.Principal, string) error
}

var _ authorizer = (*heimdall.Tenant)(nil)

func TestTestingSDKInjectsApplicationService(t *testing.T) {
	f := loadFixture(t)
	fake, _ := f.setup(t)
	ctx := t.Context()
	writes := 0
	publish := func(access authorizer, actor *heimdall.Principal) error {
		if err := access.Require(ctx, actor, "document.publish"); err != nil {
			return err
		}
		writes++
		return nil
	}
	workspace := fake.Tenant("north")
	requireCode(t, publish(workspace, authenticate(t, fake, "reader")), "forbidden")
	if writes != 0 {
		t.Fatal("denied publish wrote data")
	}
	publisher := authenticate(t, fake, "publisher")
	if err := publish(workspace, publisher); err != nil || writes != 1 {
		t.Fatalf("authorized publish returned %v with %d writes", err, writes)
	}
	if err := fake.SetFailure(heimdalltest.Audit, true); err != nil {
		t.Fatal(err)
	}
	requireCode(t, publish(workspace, publisher), "audit_unavailable")
	if writes != 1 {
		t.Fatal("failed audit released protected work")
	}
}
