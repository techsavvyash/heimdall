---
title: Testing
---

Use the TypeScript `@techsavvyash/heimdall-sdk/testing` entry point or the Go
`github.com/techsavvyash/heimdall/sdk/go/heimdalltest` package in product tests.
Each fixture owns its labels, identity provenance, memberships and dependency
failures. Setup and decisions run in memory without ZITADEL, OpenFGA or
PostgreSQL.

## Test a protected write

Give the service a narrow authorization interface such as `require` or
`Require`. At production startup inject the real workspace handle. In each test
inject a fresh fixture workspace. The service continues to use the same
workspace ID to scope the product repository.

Save the [Documents manifest](sdk/index#define-the-permissions) as `manifest.json` alongside the test. Both examples sign in a reader and a publisher through the same web client. The reader can open a document. Only the publisher should reach the write.

### TypeScript

Install the [TypeScript SDK](sdk/typescript) and Vitest (`npm install --save-dev vitest`). Save this example as `publish.test.ts` in your project root and run `npx vitest run publish.test.ts`.

```typescript
import { readFileSync } from "node:fs";
import type { Principal, Tenant } from "@techsavvyash/heimdall-sdk";
import { createTestHeimdall } from "@techsavvyash/heimdall-sdk/testing";
import { expect, test, vi } from "vitest";

function documents(
  workspace: string,
  access: Pick<Tenant, "require">,
  save: (workspace: string, id: string) => Promise<void>,
) {
  return {
    async publish(actor: Principal, id: string, signal: AbortSignal) {
      await access.require(actor, "document.publish", { signal });
      await save(workspace, id);
    },
  };
}

test("publishes only after authorization succeeds", async () => {
  const now = 1_800_000_000_000;
  const expiresAt = now + 60_000;
  const manifestJSON = readFileSync("manifest.json", "utf8");
  const fake = createTestHeimdall(manifestJSON, {
    issuer: "https://identity.example.test",
    environment: "test",
    policyVersion: "v1",
    clientPolicies: [{
      clientId: "web",
      principals: ["human"],
      modes: ["independent"],
      allGranted: true,
      administration: ["roles.list"],
    }],
    identities: [
      { label: "reader", subject: "user-1", clientId: "web", expiresAt },
      { label: "publisher", subject: "user-2", clientId: "web", expiresAt },
    ],
    members: [
      { workspaceId: "north", subject: "user-1", roles: ["reader"] },
      { workspaceId: "north", subject: "user-2", roles: ["publisher"] },
    ],
    clock: () => now,
  });
  const save = vi.fn(async (_workspace: string, _document: string) => {});
  const service = documents("north", fake.tenant("north"), save);
  const { signal } = new AbortController();
  const reader = await fake.authenticate("reader", { signal });
  const publisher = await fake.authenticate("publisher", { signal });

  await expect(service.publish(reader, "doc-1", signal))
    .rejects.toMatchObject({ code: "forbidden" });
  expect(save).not.toHaveBeenCalled();

  await service.publish(publisher, "doc-1", signal);
  expect(save).toHaveBeenCalledExactlyOnceWith("north", "doc-1");

  fake.setFailure("authorization", true);
  await expect(service.publish(publisher, "doc-1", signal))
    .rejects.toMatchObject({ code: "unavailable" });
  expect(save).toHaveBeenCalledTimes(1);
});
```

### Go

Install the [Go SDK](sdk/go). Save this example as `publish_test.go` in a package named `documents` and run `go test .` from that directory.

```go
package documents_test

import (
    "context"
    "errors"
    "os"
    "testing"
    "time"

    heimdall "github.com/techsavvyash/heimdall/sdk/go"
    "github.com/techsavvyash/heimdall/sdk/go/heimdalltest"
)

type workspaceAuthorizer interface {
    Require(context.Context, *heimdall.Principal, string) error
}

type documents struct {
    workspace string
    access workspaceAuthorizer
    save func(context.Context, string, string) error
}

func (d documents) Publish(ctx context.Context, actor *heimdall.Principal, id string) error {
    if err := d.access.Require(ctx, actor, "document.publish"); err != nil {
        return err
    }
    return d.save(ctx, d.workspace, id)
}

func TestPublish(t *testing.T) {
    manifestJSON, err := os.ReadFile("manifest.json")
    if err != nil {
        t.Fatal(err)
    }
    now := time.UnixMilli(1_800_000_000_000)
    expiry := now.Add(time.Minute).UnixMilli()
    fake, err := heimdalltest.New(manifestJSON, heimdalltest.Options{
        Issuer: "https://identity.example.test",
        Environment: "test",
        PolicyVersion: "v1",
        ClientPolicies: []heimdall.ClientPolicy{{
            ClientID: "web",
            Principals: []string{"human"},
            Modes: []string{"independent"},
            AllGranted: true,
            Administration: []string{"roles.list"},
        }},
        Identities: []heimdalltest.IdentityFixture{
            {Label: "reader", Subject: "user-1", ClientID: "web", ExpiresAt: expiry},
            {Label: "publisher", Subject: "user-2", ClientID: "web", ExpiresAt: expiry},
        },
        Members: []heimdalltest.Membership{
            {WorkspaceID: "north", Subject: "user-1", Roles: []string{"reader"}},
            {WorkspaceID: "north", Subject: "user-2", Roles: []string{"publisher"}},
        },
        Clock: func() time.Time { return now },
    })
    if err != nil {
        t.Fatal(err)
    }
    ctx := t.Context()
    reader, err := fake.Authenticate(ctx, "reader")
    if err != nil {
        t.Fatal(err)
    }
    publisher, err := fake.Authenticate(ctx, "publisher")
    if err != nil {
        t.Fatal(err)
    }
    writes := 0
    service := documents{
        workspace: "north",
        access: fake.Tenant("north"),
        save: func(_ context.Context, workspace, id string) error {
            if workspace != "north" || id != "doc-1" {
                t.Fatal("incorrect write scope")
            }
            writes++
            return nil
        },
    }
    if err := service.Publish(ctx, reader, "doc-1"); !errors.Is(err, heimdall.ErrForbidden) || writes != 0 {
        t.Fatalf("denied publish returned %v with %d writes", err, writes)
    }
    if err := service.Publish(ctx, publisher, "doc-1"); err != nil || writes != 1 {
        t.Fatalf("allowed publish returned %v with %d writes", err, writes)
    }
    if err := fake.SetFailure(heimdalltest.Authorization, true); err != nil {
        t.Fatal(err)
    }
    if err := service.Publish(ctx, publisher, "doc-1"); !errors.Is(err, heimdall.ErrUnavailable) || writes != 1 {
        t.Fatalf("unavailable publish returned %v with %d writes", err, writes)
    }
}
```

## Decisions and time

- `can` and `Can` return false for evaluated denials. `require` and
  `Require` surface the SDK's forbidden error.
- `roles` and `Roles` return sorted predefined roles for clients with
  `roles.list`. `permissions` and `Permissions` return sorted allowed
  workspace actions. `checkPermissions` and `CheckPermissions` preserve
  request order and withhold the entire result on a failure. Use snapshots
  for display and check authority again at the protected operation.
- Give identities the exact client ID in the client policy. A restricted
  client can exercise only its declared permissions, including any required
  scope supplied in the identity fixture. Workspace membership still governs
  which permissions it can exercise.
- For boundary tests, make the clock read a mutable value, authenticate, then
  change that value. The fixture's `expiresAt` or `ExpiresAt` is an exclusive
  Unix timestamp in milliseconds. A current, client-eligible decision returns
  unauthenticated at expiry. An identity observation is stale at
  `identityFreshnessMs` or `IdentityFreshnessMs` and causes unavailable until a
  new successful authentication. The default is 60,000 milliseconds. A
  configured zero uses the production 5,000-millisecond in-flight limit.
- Set a failure before the call and clear it with `false`. Identity outages
  return unavailable during authentication and current-identity checks.
  Authorization outages return unavailable when a decision needs workspace
  grants. Audit outages return audit unavailable and withhold the decision.

## Scope of the fixture

The fixture implements static workspace grants for independent human clients.
It explicitly rejects resource and dynamic workspace-role policies and client
policies for agents, delegated or instructed execution, resource rules and
administrative operations other than role listing. Asking a test workspace for
a resource returns `UnsupportedTestFeatureError` with code `unsupported` in
TypeScript or an error that matches `heimdalltest.ErrUnsupported` in Go.

Test authentication labels resolve only inside their own fixture.
Production token verification and authorization require principals verified by
their own runtime. Use real integration tests for token and issuer validation,
SSO, revocation, OpenFGA behavior, durable audit, SIEM and the unsupported
policy paths.

[Try the same checks with real services](demo)
