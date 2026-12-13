---
title: "Workspace roles"
aliases:
  - design/explorations/v06/roles
---

[[review/index|Review]]  /  [[review/authorization/index|Section overview]]

## Two independent product controls

**Agreed requirement for v0.6.0** Both SDKs must let the product developer decide whether authorized workspace administrators can adjust predefined roles, create and manage their own roles, do both or do neither. The product defines the available permissions, eligible administrators and limits. Heimdall validates and enforces them. The examples and storage design are proposals.

| Edit predefined roles | Manage custom roles | What North can do |
| --- | --- | --- |
| Off | Off | Assign existing roles under the product's assignment policy |
| On | Off | Change permitted settings on Editor without creating roles |
| Off | On | Leave Editor fixed and create External Reviewer from permitted actions |
| On | On | Adjust Editor and maintain External Reviewer independently |

Default both controls to off for existing manifests. Enabling a capability never grants administration rights by itself. Separate the authority to define roles from the authority to assign them. Reject changes that indirectly give an administrator powers they cannot grant, including edits to a role already assigned to themselves.

## Configuration example

A product might allow editing the publish switch on Editor while excluding publish from every custom role. The two permission lists are independent. Only the product can introduce new permission names or policy expressions.

```yaml
workspaceRoleControls:
  editPredefined: true
  customRoles:
    enabled: true
    allowedPermissions: [document.read, document.comment]
rolePolicy:
  editor:
    document.read: required
    document.publish:
      adjustable: true
      default: false
    document.delete: forbidden
```

Omitted pairs confer no new authority. Fail compilation on unknown actions, overlapping declarations, changes to owner invariants or a model that cannot represent workspace isolation. A false value removes one role's contribution. It does not veto a different role's valid permission.

## Usage

```typescript
const result = await tenant.rolePolicy.set(actor, {
  role: "editor", permission: "document.publish", enabled: true,
  expectedRevision: current.revision, idempotencyKey
}, { signal })
```

```go
result, err := tenant.RolePolicy().Set(ctx, actor, heimdall.RoleAdjustment{
    Role: "editor", Permission: "document.publish", Enabled: true,
    ExpectedRevision: current.Revision, IdempotencyKey: key,
})
if err != nil { return err }
```

Keep the existing roles(actor) method intact. A separate authorized rolePolicy.read operation returns the revision, declared bounds and effective switches for the settings screen. The product chooses labels and presentation. Re-read after a stale revision instead of silently overwriting another owner's change.

```mermaid
flowchart TD
  Manifest[Product permission bounds] --> Check{Authorized change at current revision?}
  Admin[Workspace administrator] --> Check
  Check -->|No| Deny[Refuse and audit]
  Check -->|Yes| Gate[Close workspace gate and journal]
  Gate --> Graph[Write workspace role relationships]
  Graph --> Verify{Outcome confirmed?}
  Verify -->|Yes| Commit[Commit revision and reopen]
  Verify -->|Unknown| Recover[Keep closed for reconciliation]
```

## Custom role lifecycle

North creates External Reviewer and assigns it to Mira. She can read and comment in North. She cannot publish under that role. South can create a role with the same display name and a different permission set. A North role ID cannot be assigned in South.

```typescript
const result = await tenant.rolePolicy.create(actor, {
  name: "External Reviewer",
  permissions: ["document.read", "document.comment"],
  expectedRevision: current.revision, idempotencyKey,
}, { signal })
```

```go
result, err := tenant.RolePolicy().Create(ctx, actor, heimdall.CustomRole{
    Name: "External Reviewer", Permissions: []string{"document.read", "document.comment"},
    ExpectedRevision: current.Revision, IdempotencyKey: key,
})
if err != nil { return err }
```

- Return a stable, workspace-scoped ID after confirmation. Creation grants nobody membership. Assign by ID through authorized membership operations. A display name is never an authorization key.
- List, rename, change permissions and retire through audited, revision-checked operations. Renaming preserves assignments. Reject deletion while assigned by default. Recreating a name must never restore old grants.
- Reject unknown or disallowed actions, reserved owner capabilities, recovery powers, wildcard escalation and references to another workspace. Apply the same checks to later edits, including changes to already assigned roles.
- Before disabling custom roles or narrowing the allowed set, preview affected assignments and require an explicit migration. Refuse incompatible activation until disallowed access is removed and verified. Never silently retain forbidden grants.

## Graph design

Use one compiled role object type for workspace-created roles. Each custom role is a scoped object whose member userset can contribute to declared workspace permissions. Creating a role writes relationships without creating new OpenFGA types or deploying a new model. Store labels and operation revisions separately from grant authority. Check workspace membership and enforce same-workspace binding on every write. Test isolation, removal and rejoin, permission changes and duplicate retries across both SDKs.

Compile fixed grants as before. For each adjustable role and permission, compile a workspace-local permission relation that can reference that workspace's role userset. Enabling adds the userset edge. Disabling removes it. The SDK constructs both sides from the same product, environment and workspace. Never accept an arbitrary userset reference from a caller.

For North, adding the editor userset to publish grants all current editors publish through this path. South has a different object. Removing Mira from North's editor role takes effect on the next fresh check without enumerating its members.

| Approach | Benefit | Cost |
| --- | --- | --- |
| Scoped userset edges | OpenFGA evaluates effective access for all readers | More relations and explicit initialization |
| Recompile a model per tenant | Direct expression of tenant policy | Conflicts with shared product store and model rollout |
| Filter in application code | Simple settings form | Two authorities and inconsistent discovery or resource checks |

Prefer the first approach subject to model size, userset validation and consistency tests. Reject configurations that exceed proven limits. Never silently drop a permission.

## Mutation and upgrade

1. Provision default edges before workspace activation. Record manifest revision and initial configuration provenance. Missing initialization keeps access closed.
2. Verify active membership, product-defined administrative authority for this operation, SSO and client restrictions. Serialize against owner removal, retirement and concurrent edits. Enforce expected revision and bind the idempotency key to the requested change.
3. Commit authorized intent, close the policy gate and dispatch the scoped edge change. Confirm through higher-consistency readback. Store the new revision and durable audit outcome before reopening. Unknown outcomes follow managed reconciliation.
4. Fresh checks, snapshots, inherited resource permissions and discovery must use the same activated model. Restrict this feature to writers and readers that honor the gate. Drain incompatible deployments before activation.
5. For a new default preserve explicit overrides within bounds. Preview changes to untouched workspaces. If a permission becomes forbidden, remove old edges before activating the new revision. Hold unresolved workspaces closed. Do not replay earlier operations against a new mapping.

**Dry run** Two owners load revision 7. One enables publishing. The second tries a different edit against revision 7 and receives a conflict. After reload, disabling publishing removes the editor path in North only. A second role may still independently grant it. A read-only integration remains restricted even when a role is enabled.

**D5** Pause the affected workspace during uncertain edits. Follow [[review/contracts/state|the recovery contract]] before reopening.
