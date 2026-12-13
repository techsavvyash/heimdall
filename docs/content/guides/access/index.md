---
title: Access control
---

Start with one question. **Can this caller publish a document in this workspace, using this client, right now?** A role label alone cannot answer it. The SDK checks the verified session or execution, the client’s limits and the current workspace permissions.

## Pick the right check

| In your app | SDK call | When to use it |
| --- | --- | --- |
| Show the available actions | `permissions` / `Permissions` | Render a menu for the selected workspace. |
| Explain some buttons | `checkPermissions` / `CheckPermissions` | Check several declared actions in order. |
| Decide between two views | `can` / `Can` | Branch on a confirmed allow or denial. |
| Protect a read or write | `require` / `Require` | Stop before the operation on denial or failure. |

Run a fresh check at the protected operation, even if a button was visible earlier. Scope the database query to the same workspace. For one record, also [check the resource](resources/checks).

## Build the flow

1. [Create a workspace and add members](access/workspaces). A workspace is a tenant inside one product.
2. [Enforce a permission](access/permissions) from TypeScript, Effect or Go.
3. [Limit a client](access/clients) so an integration can read a document even when the same user can publish in the web app.
4. [Configure roles](access/roles) and choose which changes a workspace administrator may make.
5. [Separate products](access/tenancy) that share the same infrastructure.

## Handle a refusal

| Result | Application response |
| --- | --- |
| `unauthenticated` | Ask the caller to authenticate again. |
| `forbidden` or a confirmed `false` | Deny this action. Avoid revealing protected data. |
| `invalid_argument` | Correct the request or permission name before trying again. |
| `unavailable` or `audit_unavailable` | Stop the operation and report a temporary failure. |
| `outcome_unknown` after a managed change | Keep the original operation ID and [reconcile it](operations/recovery). |

A successful permission check records an authorization decision. Your product still owns the business transaction and its outcome.
