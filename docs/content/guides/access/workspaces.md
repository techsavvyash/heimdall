---
title: Workspaces and members
---

A workspace is one tenant of a product. For example, Alex can be an owner at Acme, a reader at Northwind and absent from Globex. Use the workspace ID in every permission check and every business query.

## Create a workspace

With managed PostgreSQL, configure `authorizeWorkspaceCreation` in TypeScript or `AuthorizeWorkspaceCreation` in Go. Your policy decides who may create a workspace. The client also needs the corresponding administrative permission. The verified creator becomes the first owner.

Keep a stable idempotency key with each creation request. These examples assume a current authenticated `actor` and a backend that has enabled managed onboarding.

```typescript
if (!auth.onboarding) throw new Error("Managed onboarding is disabled");
const result = await auth.onboarding.create(
  actor, { name: "Acme", idempotencyKey }, { signal },
);
```

```go
result, err := auth.Onboarding().Create(ctx, actor, heimdall.WorkspaceCreateInput{
    Name: "Acme", IdempotencyKey: idempotencyKey,
})
if err != nil {
    return err
}
```

Store the returned workspace and operation IDs. Open the workspace only when its status is `active`. If it is `pending`, inspect the original operation with `get` or `Get`. Resume retryable work with `resume` or `Resume`. For `recovery_required`, [resolve the existing operation](operations/recovery) before retrying.

## Build a workspace picker

Use `auth.createWorkspaceDiscovery` in TypeScript or `auth.NewWorkspaceDiscovery` in Go. Supply the cursor signing keys. Managed storage can supply the workspace candidates. If your application already has a catalog, pass a stable, ordered scan of active workspaces as the source.

Call `list` or `List` with the authenticated principal and an optional cursor. Heimdall checks current OpenFGA membership for the candidates it examines. Follow the returned cursor even if a page contains fewer items than requested. After selection, authorize the [actual request](access/permissions) again.

## Change a membership

Select `auth.tenant(workspaceId).memberships` or `auth.Tenant(workspaceID).Memberships()`. Use the target's verified issuer and subject. Keep an idempotency key for each intended mutation.

| Task | TypeScript | Go |
| --- | --- | --- |
| List members | `list` | `List` |
| Add a member with roles | `add` | `Add` |
| Change assigned roles | `assignRoles` | `AssignRoles` |
| Remove a member | `remove` | `Remove` |
| Grant ownership to an existing member | `grantOwner` | `GrantOwner` |
| Drop ownership but keep membership | `revokeOwner` | `RevokeOwner` |
| Remove an owner’s membership | `removeOwner` | `RemoveOwner` |
| Transfer ownership | `transferOwnership` | `TransferOwnership` |

An authorized directory request returns a page of human and agent members. Use optional identity enrichment for display fields. Your application controls search, sorting and presentation. Keep a product profile only for data your app owns. You can reference an identity by issuer and subject without copying the provider’s entire directory.

## Remove access

Maintain at least one owner. A transfer promotes the eligible target before removing the previous owner’s grant. For ordinary members, removal ends access to this workspace. Memberships and sessions for other workspaces follow their own rules. [Revoke sessions](identity/sessions) separately when you want to sign the person out.

For permanent closure, use the managed tenant’s `retire` or `Retire` operation. Keep its receipt and use a new workspace ID for any replacement. Your application handles the retention or deletion of its own data.
