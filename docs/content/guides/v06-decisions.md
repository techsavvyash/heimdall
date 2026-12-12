---
title: Check workspace permissions in the v0.6 prerelease
---

This guide applies to the v0.6 development branch. Start with
[[guides/v06-identity|bound identity]] and the permission names declared in your
product manifest. Use `permissions` to build a menu, `checkPermissions` to
explain a set of actions, and `require` at the point where your backend
performs the protected work.

## Set a ceiling for each verified client

The same person can hold an editing role and sign in through a read-only
integration. Heimdall checks their current workspace authority within the
calling application's ceiling. An allow requires both. When enterprise
sign-in applies, the principal must also satisfy the workspace's current SSO
policy.

| Deployment | TypeScript | Go |
| --- | --- | --- |
| Direct human clients with bound sessions | `RuntimeOptions.clientPolicies` | `Options.ClientPolicies` |
| Clients for agents or verified tasks | `RuntimeOptions.authority.clients` | `Options.Authority.Clients` |

Choose one registry for the deployment. The direct registry covers every
registered human client from the identity configuration and accepts only the
`human` principal kind and `independent` mode. Use the authority registry when
the deployment also needs verified task bindings. [[guides/v06-agents|Agent clients and workload evidence]], [[guides/v06-delegation|Delegated and instructed executions]]

Configure each entry with the exact provider client ID. The following wired
options assume the identity configuration has two human clients and the
manifest declares `document.read` and `document.publish`. The web client can
exercise all declared business permissions its principal currently holds. The
integration can exercise only `document.read`. Give either application
separate entries in `administration` or `Administration` for the SDK
administrative operations it needs.

```typescript
import type { RuntimeOptions } from "@techsavvyash/heimdall-sdk";

export function withDocumentClients(
  base: RuntimeOptions,
  webClientId: string,
  integrationClientId: string,
): RuntimeOptions {
  return {
    ...base,
    clientPolicies: [
      {
        clientId: webClientId,
        principals: ["human"],
        modes: ["independent"],
        allGranted: true,
      },
      {
        clientId: integrationClientId,
        principals: ["human"],
        modes: ["independent"],
        permissions: [{ permission: "document.read" }],
      },
    ],
  };
}
```

```go
package documents

import heimdall "github.com/techsavvyash/heimdall/sdk/go"

func WithDocumentClients(
    base heimdall.Options, webClientID, integrationClientID string,
) heimdall.Options {
    base.ClientPolicies = []heimdall.ClientPolicy{
        {
            ClientID: webClientID, Principals: []string{"human"},
            Modes: []string{"independent"}, AllGranted: true,
        },
        {
            ClientID: integrationClientID, Principals: []string{"human"},
            Modes: []string{"independent"},
            Permissions: []heimdall.ClientRule{{Permission: "document.read"}},
        },
    }
    return base
}
```

A workspace rule uses the declared workspace permission name. A resource rule
supplies `resourceType` or `ResourceType` and the permission declared on that
type. The resource check also needs the concrete record. Unknown clients,
unknown rule targets, and duplicate rules fail closed. [[review/authorization/decisions|Client policy contract]]

### Require granted scope evidence where available

Set `requiredScope` in TypeScript or `RequiredScope` in Go on an explicit
business rule for a direct, independent human client. Leave `allGranted` or
`AllGranted` disabled for that client. The SDK checks an exact,
case-sensitive match against the scopes returned by authenticated introspection
of that access token. The originating client comes from verified client
evidence. The audience identifies the API receiving the token. Requested
scopes, headers, and fields from an ID token carry no application permission.

A scope requirement can narrow a client rule. Current workspace membership and
permission still have to allow the operation. Missing scope evidence denies
that rule. A malformed scope response fails identity verification.
Ordinary sign-in scopes such as `openid`, `profile`, and `offline_access` are
ineligible as application scope requirements.

In the pinned ZITADEL lab, introspection reported `openid` and omitted the
requested custom `report.read` scope both on issuance and after refresh. A
rule requiring `report.read` therefore denies. The explicit read-only ceiling
above uses the workspace grant to authorize reading through that integration.

## Use the same check from every route

Authenticate each ingress independently and pass the SDK-created principal to
one backend operation. A web handler and an integration handler can call the
same TypeScript function below. Heimdall applies the ceiling from the verified
principal. The handler selects a workspace using your product's routing and
uses that same workspace for the write.

```typescript
import type { DecisionActor, Heimdall } from "@techsavvyash/heimdall-sdk";

export async function publishDocument(
  auth: Heimdall, actor: DecisionActor, workspaceId: string,
  publish: (workspaceId: string) => Promise<void>, signal: AbortSignal,
): Promise<void> {
  await auth.tenant(workspaceId).require(actor, "document.publish", { signal });
  await publish(workspaceId);
}

export async function workspaceActions(
  auth: Heimdall, actor: DecisionActor, workspaceId: string, signal: AbortSignal,
) {
  const tenant = auth.tenant(workspaceId);
  const menu = await tenant.permissions(actor, { signal });
  const decisions = await tenant.checkPermissions(
    actor, ["document.read", "document.publish"], { signal },
  );
  return { menu, decisions };
}
```

With Effect, obtain `Heimdall` from your runtime layer. The scoped operation
receives cancellation from Effect.

```typescript
import { Effect } from "effect";
import type { DecisionActor } from "@techsavvyash/heimdall-sdk";
import { Heimdall } from "@techsavvyash/heimdall-sdk/effect";

export const publishDocument = (
  actor: DecisionActor, workspaceId: string,
  publish: (workspaceId: string) => Effect.Effect<void>,
) => Effect.gen(function* () {
  const auth = yield* Heimdall;
  const tenant = yield* auth.tenant(workspaceId);
  yield* tenant.require(actor, "document.publish");
  yield* publish(workspaceId);
});

export const workspaceActions = (actor: DecisionActor, workspaceId: string) =>
  Effect.gen(function* () {
    const auth = yield* Heimdall;
    const tenant = yield* auth.tenant(workspaceId);
    const menu = yield* tenant.permissions(actor);
    const decisions = yield* tenant.checkPermissions(actor, ["document.read", "document.publish"]);
    return { menu, decisions };
  });
```

Go passes the request context through both authorization and the protected
callback.

```go
package documents

import (
    "context"

    heimdall "github.com/techsavvyash/heimdall/sdk/go"
)

func PublishDocument(
    ctx context.Context, auth *heimdall.Client, actor *heimdall.Principal,
    workspaceID string, publish func(context.Context, string) error,
) error {
    if err := auth.Tenant(workspaceID).Require(ctx, actor, "document.publish"); err != nil {
        return err
    }
    return publish(ctx, workspaceID)
}

func WorkspaceActions(
    ctx context.Context, auth *heimdall.Client, actor *heimdall.Principal, workspaceID string,
) ([]string, []heimdall.PermissionDecision, error) {
    tenant := auth.Tenant(workspaceID)
    menu, err := tenant.Permissions(ctx, actor)
    if err != nil {
        return nil, nil, err
    }
    decisions, err := tenant.CheckPermissions(ctx, actor, []string{"document.read", "document.publish"})
    if err != nil {
        return nil, nil, err
    }
    return menu, decisions, nil
}
```

A confirmed denial is `false` from `can` or `Can` and `forbidden` from
`require` or `Require`. Identity, dependency, cancellation and audit errors
remain errors. For record-specific work, use the resource handle to require
the declared permission on that record. Recheck the workspace or resource
permission whenever the operation runs.

## Read an audited batch

`permissions` or `Permissions` returns allowed workspace permission names in
sorted order. `checkPermissions` or `CheckPermissions` returns one
`{ permission, allowed }` or `PermissionDecision{Permission, Allowed}` per
requested action in input order. A role label and a menu are display data.
A resource permission requires its own concrete record check.

- An explicit batch accepts up to 256 unique declared workspace permission
  names. Duplicates, unknown names, and oversized requests fail with
  `invalid_argument`. An empty request still runs the audited identity and
  workspace checks.
- The SDK resolves local client denials and sends eligible direct requests to
  OpenFGA under higher consistency. `permissionBatchSize` or
  `PermissionBatchSize` sets the chunk size from 1 to 50. Omit the TypeScript
  setting or leave its Go value at zero to use the default of 50.
  Verified task principals use their current task authority for each eligible
  action.
- A successful batch records a durable request and terminal decision for each
  item, linked to the batch decision. An incomplete or malformed provider response, a changing managed
  workspace revision, cancellation, or audit failure withholds the result.
  Completed item decisions remain in the audit trail when a later item fails.
  Treat the returned error as a failed snapshot, even when some items were
  evaluated.

```mermaid
flowchart LR
  A[Verified principal and workspace] --> B[Commit linked item requests]
  B --> C[Apply client ceiling]
  C --> D[Check eligible permissions]
  D --> E[Verify complete results and stable workspace]
  E --> F[Commit terminal decisions]
  F --> G[Return ordered decisions]
  D -->|Dependency failure| H[Withhold snapshot and audit incomplete work]
  E -->|Changed scope or incomplete response| H
  F -->|Audit failure| I[Return audit unavailable]
```

### Size the managed audit budget

Each snapshot opens one parent decision and one child per action. With
PostgreSQL the SDK commits the child requests as a group before querying
OpenFGA. A second transaction records their outcomes. Every child keeps its
own receipt and the original workspace revision.

The audit store reserves **two events, 3,000,000 bytes and 64 delivery slots**
for each pending decision so that completion or recovery can still be
recorded. The 40-action example needs room for 41 simultaneous reservations,
or 123,000,000 bytes. At 256 actions that becomes 771,000,000 bytes. These
figures describe quota headroom. Actual payloads are charged separately.
Allow space for existing history, concurrent requests, sink deliveries and
retention metadata as well. Each new pending decision accounts for four
retention rows including its two reserved rows.

Changing the OpenFGA chunk size leaves those reservations unchanged. If the
store cannot admit the requests, the SDK returns `audit_unavailable` and
withholds the snapshot. Show an unavailable state and investigate capacity.
A product that needs just a few permissions can request them explicitly.

Use the snapshot to render the current UI and run a fresh check in every
protected handler. [[design/audit-contract|Durable decision audit]],
[[guides/v06-roles|Configure workspace role policies]]
