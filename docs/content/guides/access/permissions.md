---
title: Permission checks
---

Start with a [verified session](identity/sessions) and the permission names declared in your
product manifest. Use `permissions` to build a menu, `checkPermissions` to
explain a set of actions, and `require` at the point where your backend
performs the protected work.

## Use the same check from every route

Authenticate each ingress independently and pass the SDK-created principal to
one backend operation. A web handler and an integration handler can call the
same TypeScript function below. Heimdall applies the ceiling from the verified
principal. The handler selects a workspace using your product's routing and
uses that same workspace for the write.

### TypeScript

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

### Effect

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

### Go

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

For large batches, [budget for audit capacity](operations/audit#budget-for-batches). [Set client limits](access/clients) to narrow the operations each application can perform.
