---
title: Sessions and revocation
---

Keep a session handle and its registered client ID together. Authenticate them again on each protected request. A browser session defaults to eight hours absolute and 30 minutes idle. Your issuer may end it sooner.

## Set lifetimes

- Recover the credential for the verified client and call `authenticate` or `Authenticate` on each protected request. Pass that request's principal to the target workspace's `require` or `Require` before reading or writing business data. Use the permission declared in your manifest. Apply this backend check even when the UI displays a product role.
- Set absolute and idle limits per registered client. A workspace can tighten the permitted session age within product-defined bounds.
- Configure `identity.workspace` or `IdentityOptions.Workspace` with permitted authentication-age and idle ranges and a trusted resolver. Return a monotonic revision for each workspace policy change, including an explicit revision when removing a previous override. Use `null` or `nil` for genuine absence. Treat an unavailable policy source as an error and require reauthentication at the applicable deadline.

For a foreground request, pass `activity: true` in TypeScript or `Activity: true` in Go. Use `sessions.refresh` or `Sessions().Refresh` for refresh, and store the returned credential atomically. A refresh does not reset the absolute deadline.

## Choose what to revoke

| Goal | TypeScript | Go |
| --- | --- | --- |
| Show active sessions | `sessions.list` | `Sessions().List` |
| Sign out one session family | `sessions.revoke` | `Sessions().Revoke` |
| Sign out a subject across this product and environment | `sessions.revokeAll` | `Sessions().RevokeAll` |
| Sign out everyone using one client | `sessions.revokeByClient` | `Sessions().RevokeByClient` |

Use the opaque cursor for pagination. For self-service, the SDK verifies ownership. For another user or a whole client, supply `authorizeManagement` or `AuthorizeManagement`. To remove someone from one workspace while keeping their other sessions, [remove that membership](access/workspaces).

## Verify the cutoff

When an authorized operator revokes a session, the committed cutoff takes effect across replicas immediately. The SDK also attempts to revoke the matching refresh grant in ZITADEL. Store the operation key with the product request. If a response is lost, repeat the same command with the same key and authorized actor. A later login remains valid.

| Result | Product response |
| --- | --- |
| `status = confirmed` | Report that Heimdall has signed out the affected sessions. Read the separate cleanup field before reporting anything about the issuer. |
| `providerCleanup = confirmed` | The SDK received a successful response for each known current refresh grant in this operation, or no such grants needed cleanup. |
| `providerCleanup = pending` | A dependency failed, a rotation is still in progress or a batch has more work. Retry with backoff. |
| `providerCleanup = unknown` | The issuer may have rotated a token without returning its successor. Keep the local cutoff in force and record an unresolved issuer outcome. A late, verified successor can allow a later retry to resolve it. |

Your application can run a bounded maintenance pass for one registered client. Require a fresh verified principal and explicitly allow the `retryProviderCleanup` action in the deployment's session management policy. Each call processes up to eight matching families. The operation can include multiple users. It never restores access or returns a refresh token.

### TypeScript

```ts
const state = await auth.sessions!.retryProviderCleanup(operator, clientId, { signal })
```

### Effect

```ts
const state = yield* service.sessions!.retryProviderCleanup(operator, clientId)
```

### Go

```go
state, err := auth.Sessions().RetryProviderCleanup(ctx, operator, clientID)
```

Schedule retries through the product's existing job runner. Do not broaden a failed single-session cleanup to a global sign-out.

[Protect a request](access/permissions) · [Rotate an agent credential](agents/credentials)
