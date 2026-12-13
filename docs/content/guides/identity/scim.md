---
title: SCIM provisioning
---

Use SCIM when your customer’s directory controls who can join and who must lose access. Your application maps the ZITADEL organization to a workspace, schedules directory work and decides which activation is approved. Heimdall checks directory state and applies the access changes.

## Connect a directory

1. Configure the customer’s SCIM writer in the intended ZITADEL organization. Keep a separate, organization-scoped reader credential on your backend.
2. Use `createDirectoryReader` from `@techsavvyash/heimdall-sdk/provisioning` or `provisioning.NewDirectoryReader` in Go to read the current identity. Track the issuer, subject, organization and SCIM external ID.
3. Choose [`scim-only` enrollment](identity/enrollment). Return authoritative state through `readDirectory` or `ReadDirectory`. Supply the approved activation ID from your product’s lifecycle records. A previous activation cannot authorize a new grant.
4. Apply the [directory migrations](https://github.com/techsavvyash/heimdall/tree/sdk/go/v0.6.0/contracts/persistence/directory) in order. Schedule observations and retry pending cleanup from your product’s job runner.

## Deactivate a user

For each tracked identity, use `createDirectoryDeactivation` from the PostgreSQL adapter or `postgres.NewDirectoryDeactivation` in Go. When a user becomes inactive or disappears, the adapter records the denial and cleanup intent and invalidates the affected sessions. Keep the identity blocked while you reconcile managed grants.

```mermaid
flowchart TD
  A[Observe directory user] --> B{Current state}
  B -->|Inactive or missing| C[Block access and invalidate sessions]
  C --> D[Reconcile managed grants]
  D --> E{Cleanup confirmed?}
  E -->|No| F[Keep denied and retry cleanup]
  F --> D
  E -->|Yes| G[Wait for a new approved activation]
  B -->|Active| H[Check approval and enrollment policy]
  G --> H
```

## Reactivate safely

In managed mode, grant the lifecycle worker `USAGE` on `heimdall_managed` and `SELECT` on `heimdall_managed.operations`. Both SDKs check for unfinished membership changes to the same subject before acknowledging cleanup. A conflict keeps the identity denied. Reconcile the pending operation through the managed recovery path, then retry cleanup for the same revision. A confirmed pre-dispatch cancellation is safe to retry. An uncertain graph write keeps the workspace blocked until the outcome is resolved.

Require a fresh active read and a new approved activation before granting access again. Test deactivation and reactivation separately for each directory. SCIM group-to-role synchronization is outside the v0.6.0 API.

[Membership changes](access/workspaces) · [Recover uncertain writes](operations/recovery)
