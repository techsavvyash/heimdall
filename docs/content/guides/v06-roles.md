---
title: Configure workspace roles in the v0.6 prerelease
---

This guide applies to the v0.6 development branch. An enabled role policy
lets authorized workspace administrators adjust selected predefined
permissions or manage custom roles within product bounds. The product selects
each capability independently.

## Declare the bounds and eligible administrators

Add `workspaceRoleControls` to opt in. Set `editPredefined` to allow named
switches on predefined roles. Set `customRoles.enabled` to allow custom roles
with a nonempty list of allowed permissions and eligible assignment roles.
Omit the controls to keep ordinary predefined role assignments without a
workspace role policy. This manifest fragment assumes that `editor` already
grants `document.read`, that `owner` is the owner role, and that all names
appear in the product's manifest.

```json
{
  "workspaceRoleControls": {
    "editPredefined": true,
    "protectedPermissions": ["members.manage"],
    "customRoles": {
      "enabled": true,
      "allowedPermissions": ["document.read"],
      "assignmentRoles": ["owner"]
    }
  },
  "rolePolicy": {
    "editor": {
      "document.publish": { "adjustable": true, "default": false }
    }
  }
}
```

A role's baseline grants stay in `roles`. Use `rolePolicy` for separate role
and permission pairs. A `required` pair adds a fixed grant. A `forbidden`
pair adds no grant. An adjustable pair follows its default until changed by a
workspace administrator. With predefined editing off, adjustable pairs retain
their declared defaults as fixed behavior. Disabling an editor's publishing
switch removes that role's contribution. A separate role can still grant
publishing.

The owner role's baseline is protected. `protectedPermissions` keeps named
permissions out of adjustments and custom roles. The current limits are 32
adjustable pairs per manifest, 24 allowed custom permissions, 32 custom roles
per workspace, 256 recorded assignments per custom role, and 100 graph
relationship changes per operation. [[review/authorization/roles|Workspace role contract]]

Use [[guides/v06-identity|bound human identity]] and
[[guides/v06-decisions|verified client ceilings]]. Enable managed PostgreSQL
workspace and operation storage, membership generations, the pinned OpenFGA
model, and durable audit. Install the role-policy schema with its readiness
checks and runtime grants from `contracts/persistence/rolepolicy/README.md`.

Set `RuntimeOptions.rolePolicy` to a `WorkspaceRolePolicyOptions` in
TypeScript, or `Options.RolePolicy` to a `*heimdall.WorkspaceRolePolicyOptions`
in Go. Use trusted backend callbacks.

| Callback | What your product decides |
| --- | --- |
| `authorize` / `Authorize` | Whether this verified human can read or make the requested role change in the workspace. |
| `authorizeMaintenance` / `AuthorizeMaintenance` | Whether they can initialize, preview, migrate, or recover a role policy. |
| `authorizeGrant` / `AuthorizeGrant` | Whether they may confer a requested permission. Heimdall also checks that they can currently exercise it. |
| `verifyQuiescence` / `VerifyQuiescence` | Whether the supplied proof establishes that the previous writers and their outstanding requests have drained for the pinned operation. |

Allow the corresponding `role_policy.*` entries in the administrative client's
ceiling. Give maintenance clients only the operations they need. Creating a
custom role and assigning it are separate actions. Assignment requires a
configured assignment role on the administrator, authority to confer the
selected permissions, and current membership for the recipient.

## Initialize a workspace and apply a change

Complete managed onboarding to establish the initial owner. An authorized
maintenance operator then runs `initialize` or `Initialize` once per workspace
with a stable idempotency key. The SDK establishes the default graph
relationships and the first policy revision. A missing or incompatible role
policy closes ordinary authorization and administrative changes for that
workspace. Explicit role maintenance can also run on a suspended workspace.

Each ordinary mutation takes the revision from the policy snapshot the
administrator reviewed. A stale revision returns `conflict`. Read the current
policy again and have the administrator reconsider the intended change. Keep
the same key when retrying the same command. Give a newly reviewed command its
own key.

The Promise interface puts the cancellation signal in the last argument.

```typescript
import { HeimdallError, type Heimdall, type Principal } from "@techsavvyash/heimdall-sdk";

export async function initializeRoles(
  auth: Heimdall, operator: Principal, workspaceId: string, key: string, signal: AbortSignal,
) {
  const roles = auth.tenant(workspaceId).rolePolicy;
  if (!roles) throw new HeimdallError("unavailable");
  return roles.initialize(operator, { idempotencyKey: key }, { signal });
}

export async function enableEditorPublishing(
  auth: Heimdall, administrator: Principal, workspaceId: string,
  expectedRevision: number, key: string, signal: AbortSignal,
) {
  const roles = auth.tenant(workspaceId).rolePolicy;
  if (!roles) throw new HeimdallError("unavailable");
  return roles.set(administrator, {
    role: "editor",
    permission: "document.publish",
    enabled: true,
    expectedRevision,
    idempotencyKey: key,
  }, { signal });
}
```

Read the revision with `roles.read(administrator, { signal })`. With Effect,
the same operations run through the scoped runtime and take no signal
argument.

```typescript
import { Effect } from "effect";
import { HeimdallError, type Principal } from "@techsavvyash/heimdall-sdk";
import { Heimdall } from "@techsavvyash/heimdall-sdk/effect";

export const enableEditorPublishing = (
  administrator: Principal, workspaceId: string, expectedRevision: number, key: string,
) => Effect.gen(function* () {
  const auth = yield* Heimdall;
  const tenant = yield* auth.tenant(workspaceId);
  const roles = tenant.rolePolicy;
  if (!roles) return yield* Effect.fail(new HeimdallError("unavailable"));
  return yield* roles.set(administrator, {
    role: "editor",
    permission: "document.publish",
    enabled: true,
    expectedRevision,
    idempotencyKey: key,
  });
});
```

In Go, `tenant.RolePolicy()` returns the scoped API when the feature is
enabled. Read the policy with `roles.Read(ctx, administrator)`.

```go
package documents

import (
    "context"

    heimdall "github.com/techsavvyash/heimdall/sdk/go"
)

func InitializeRoles(
    ctx context.Context, tenant *heimdall.Tenant, operator *heimdall.Principal, key string,
) (heimdall.RolePolicyStatus, error) {
    roles := tenant.RolePolicy()
    if roles == nil {
        return heimdall.RolePolicyStatus{}, heimdall.ErrUnavailable
    }
    return roles.Initialize(ctx, operator, heimdall.RolePolicyInitialization{IdempotencyKey: key})
}

func EnableEditorPublishing(
    ctx context.Context, tenant *heimdall.Tenant, administrator *heimdall.Principal,
    expectedRevision int64, key string,
) (heimdall.RolePolicyStatus, error) {
    roles := tenant.RolePolicy()
    if roles == nil {
        return heimdall.RolePolicyStatus{}, heimdall.ErrUnavailable
    }
    return roles.Set(ctx, administrator, heimdall.RoleAdjustment{
        Role: "editor", Permission: "document.publish", Enabled: true,
        ExpectedRevision: expectedRevision, IdempotencyKey: key,
    })
}
```

### Manage custom roles

| Task | TypeScript Promise or Effect | Go |
| --- | --- | --- |
| Create a role | `create` with `name` and `permissions` | `Create` with `heimdall.CustomRole` |
| Change its name or permissions | `update` with `roleId` and the fields to update | `Update` with `heimdall.RolePolicyUpdate` |
| Assign or unassign it | `assign` or `unassign` with `roleId` and the target's `issuer` and `subject` | `Assign` or `Unassign` with `heimdall.WorkspaceRoleAssignment` |
| Retire it | `retire` with `roleId` | `Retire` with `heimdall.RolePolicyRetirement` |

Supply the current expected revision and an idempotency key for every change.
Use the `roleId` or `RoleID` from the confirmed creation result to assign it
in the same workspace. A display name is a label. To retire a role, unassign
its recipients first. An administrator cannot assign a role to themselves or
expand a role currently assigned to them. Removing and rejoining a workspace
changes the membership generation, so an old custom role assignment cannot
start granting access again.

```mermaid
flowchart TD
  A[Review role bounds and current revision] --> B[Authorize administrator and permission grant]
  B --> C[Reserve workspace gate and journal intent]
  C --> D[Apply scoped graph changes]
  D --> E{Confirmed by readback?}
  E -->|Yes| F[Commit revision and audit outcome]
  F --> G[Release workspace gate]
  E -->|Uncertain| H[Keep workspace blocked]
  H --> I[Prove writer quiescence and recover]
  I --> F
```

## Promote a new policy revision

1. Register the previous config and manifest pairs in `previousDeployments`
   or `PreviousDeployments` on the candidate runtime. TypeScript pairs use
   `{ configJSON, manifestJSON }`. Go uses `heimdall.RolePolicyDeployment`
   with `ConfigJSON` and `ManifestJSON`. The pairs must have an older manifest
   version and match the product, environment, ZITADEL project, issuer,
   audience, client, and OpenFGA service and store. The owner, predefined role, permission and
   resource mappings must be compatible. Heimdall verifies the exact previous
   model with the current deployment's OpenFGA credential.
2. Run `preview(operator, { signal })`, the Effect form `preview(operator)`,
   or `Preview(ctx, operator)` on the candidate. Review the previous and
   candidate bindings, the snapshot revision, affected custom roles and their
   assignments, removed adjustments, and changed defaults.
3. Resolve incompatible custom roles while their old policy is active. Remove
   permissions the candidate excludes. If custom roles are being disabled,
   unassign recipients and retire those roles. Split changes that would exceed
   the graph relationship limit into staged operations under the old policy.
4. Drain the prior writers and obtain scope-bound quiescence evidence. Call
   `migrate` or `Migrate` with the reviewed `expectedRevision` or
   `ExpectedRevision`, the stable idempotency key and the proof. The migration
   keeps compatible custom assignments and explicit predefined overrides.
   Untouched switches take the new defaults. Ordinary checks and changes
   remain closed under the candidate until the matching policy is confirmed.

The Go mutation takes a `heimdall.RolePolicyMigration`. The TypeScript Promise
call uses `migrate(operator, { expectedRevision, idempotencyKey, proof }, { signal })`.
The Effect form takes the same operator and input object.

## Recover an uncertain change

If the SDK returns `outcome_unknown`, keep the reported operation ID and the
workspace gate in place. Have an authorized maintenance operator establish
writer quiescence for that operation. Use
`recover(operator, { operationId, proof }, { signal })`, or omit the final
argument in Effect. In Go use
`Recover(ctx, operator, heimdall.RolePolicyRecoveryInput{OperationID: id, Proof: proof})`.
Recovery verifies the pinned graph state and commits a durable outcome. It can
confirm the intended change or record the prior state as a failed change. If
neither state can be proven, the workspace stays closed.

Keep the operation identifier with the product request. An uncertain write
requires recovery before another change. [[review/contracts/state|Managed recovery and workspace gates]]
