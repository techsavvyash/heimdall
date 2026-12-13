---
title: Managed ownership and workspace retirement
---

Heimdall delivers these changes in two steps. Multiple owners extends workspace administration. Workspace retirement adds an irreversible managed lifecycle operation. Both use the existing PostgreSQL mutation gate, OpenFGA as the authority for authorization relationships, and the durable audit outbox.

## Multiple owners

Set `multipleOwners: true` in the product manifest and deploy that manifest version with a compatible TypeScript or Go SDK. New workspaces still begin with one owner. Products that omit the option keep bootstrap and transfer as their only ways to assign ownership.

| TypeScript / Go membership method | Effect |
| --- | --- |
| `grantOwner` / `GrantOwner` | Grant ownership to an existing member and preserve their other roles. |
| `revokeOwner` / `RevokeOwner` | Remove the owner assignment and keep membership and other roles. |
| `removeOwner` / `RemoveOwner` | Remove the target owner's membership and all their direct roles. An owner may use this to leave. |
| `importOwner` / `ImportOwner` | Add the member tuple and owner assignment as needed. Preserve other grants. Require a ZITADEL operator bearer and a separate, explicit `authorizeOwnerImport` / `AuthorizeOwnerImport` deployment policy. |

The first three methods require an authenticated workspace owner. All methods take a target issuer and subject and an idempotency key. Grant, revoke, and removal use the existing tenant SSO policy. An operator import authorizes the verified operator and target against its own product, environment, and workspace policy. The policy receives the product's declared owner role. Ordinary membership and import APIs continue to protect the owner role and owner membership.

For revocation and removal, Heimdall reads the direct owner assignments at higher consistency and verifies that at least one other principal from the deployment issuer has both an owner assignment and direct membership. This is a graph invariant. ZITADEL and SCIM can independently deactivate an owner. Restoring operator access after every owner is deactivated requires an explicit deployment policy. Transfer still verifies the recipient's membership and confirms their owner grant before revoking the initiating owner's grant. All other owner assignments are preserved.

```mermaid
sequenceDiagram
    participant A as Owner Alice
    participant B as Owner Bob
    participant SDK as Heimdall
    participant FGA as OpenFGA
    participant DB as Journal and audit
    A->>SDK: Leave workspace
    B->>SDK: Leave workspace
    SDK->>FGA: Read owners at higher consistency
    SDK->>DB: Compare workspace revision and reserve intent
    DB-->>SDK: One request reserves the workspace
    SDK->>FGA: Remove one owner and verify grants
    SDK->>DB: Commit completion and release gate
    SDK-->>B: Conflict or last-owner rejection
```

A retry of a historical operation returns its receipt. It cannot restore an old assignment. A lost OpenFGA write response requires the existing membership recovery procedure with verified writer quiescence. The workspace remains blocked until the postconditions and durable completion are verified.

Drain legacy managed writers and run the managed schema upgrade before enabling this option. SDKs supporting the feature also accept the original schema for products using the previous behavior. Legacy SDKs refuse the upgraded managed protocol. Consolidate owners while the feature is enabled before returning a product to single-owner administration.

```sh
cd sdk/go
go run ./cmd/heimdall-migrate --upgrade-managed-ownership --writers-drained \
  --sql ../../contracts/persistence/managed/0002.sql
```

## Workspace retirement

Configure the dedicated read-only `authorizeWorkspaceRetirement` or `AuthorizeWorkspaceRetirement` policy on the managed runtime. It receives the verified principal and scoped workspace ID. Heimdall also enforces the workspace owner check against the pinned OpenFGA model. It denies retirement when the deployment does not configure a policy.

```ts
const receipt = await heimdall.tenant(workspaceId).retire!(
  actor,
  { idempotencyKey: stableRetireKey },
  { signal },
);
```

```go
receipt, err := client.Tenant(workspaceID).Retire(ctx, actor,
    heimdall.WorkspaceRetirementInput{IdempotencyKey: stableRetireKey})
```

Use the same key to retrieve a historical receipt. Keys are scoped by product, environment, initiating principal, and operation kind. The fingerprint binds the workspace ID. A `retired` receipt confirms cleanup and the permanent tombstone. A `pending` receipt with reason `recovery_required` requires `recoverWorkspaceRetirement` or `RecoverWorkspaceRetirement` under the existing operator quiescence procedure. Keep the operation ID and reuse the original key after recovery.

An active or suspended workspace can enter retirement only when no other mutation owns the gate. Reserve the immutable intent and audit in the same transaction that blocks the workspace. Keep it blocked through cleanup, recovery, and terminal completion.

Enumerate direct tuples whose object is the exact workspace and delete them in batches of up to 20. Read the first page again after each batch so removal cannot invalidate a pagination cursor. Verify an empty result before confirming. Managed completion atomically tombstones the workspace, removes discovery candidates, and retains the operation receipt and reserved workspace ID. Receipt replay never resumes a retired workspace. A lost dispatch leaves the workspace blocked. Recovery must verify writer quiescence before continuing cleanup.

This operation retires Heimdall access and purges direct workspace tuples. Persisted grants on separate resource objects require a separate inventory and cleanup contract. Products own deletion of business records and coordination with previously authorized in-flight application transactions.

```mermaid
flowchart LR
    Request[Verified owner and product policy] --> Block[Commit audit intent and block workspace]
    Block --> Purge[Delete and verify bounded batches]
    Purge --> Done[Commit tombstone and remove discovery candidates]
    Purge --> Uncertain[Keep workspace blocked on uncertainty]
    Uncertain --> Drain[Verify writer quiescence]
    Drain --> Purge
```

### Upgrade for retirement

Run the ownership migration first on managed protocol 1. With legacy writers drained, upgrade managed protocol 2 before enabling retirement.

```sh
cd sdk/go
go run ./cmd/heimdall-migrate --upgrade-managed-retirement --writers-drained \
  --sql ../../contracts/persistence/managed/0003.sql
```

Keep all workspace tuple writers on the managed path. The retirement journal gates cooperating SDK calls. A direct OpenFGA writer or low-level bootstrap tool can write tuples outside that gate. The tombstone still denies managed access, and those and separate resource tuples require their own cleanup. Replaying an earlier create returns its historical receipt and cannot reactivate the retired workspace.

See the [[../evidence/managed-multiple-owners|multiple-owner verification]] and [[../evidence/managed-workspace-retirement|retirement and release verification]].
