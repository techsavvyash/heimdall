---
title: "Sessions and members"
aliases:
  - design/explorations/v06/lifecycle
---

[[review/index|Review]]  /  [[review/identity/index|Section overview]]

## Runtime session policies

Configure absolute and idle limits for each browser, native or CLI registration at runtime startup. A workspace resolver can apply versioned settings to existing sessions within product-defined ranges. The product decides which settings administrators can change and verifies their authority.

### Integration

Set `identity.clients[].limits` in TypeScript or `SignInClient.Limits` in Go. Browser defaults are eight hours absolute and thirty minutes idle. The device profiles require explicit limits. Configure `identity.workspace` or `IdentityOptions.Workspace` to read current workspace rules, and set the permitted authentication age and idle ranges in milliseconds.

The SDK supplies the verified client and trusted product, environment and workspace scope. The resolver returns a versioned rule, explicit absence or an error. Return a new revision when retiring a prior override. Keep policy changes and authorization for settings edits in your product's workflow. [[guides/v06-identity#authorize-every-request-and-manage-sessions|Identity integration guide]]

| Control | Who decides | What expires |
| --- | --- | --- |
| Client absolute lifetime | Product | The product session measured from its original start |
| Client idle timeout | Product | The session after inactivity on that client |
| Maximum age of workspace authentication | Product or an explicitly authorized administrator within bounds | Evidence for this workspace, measured from verified authentication |
| Workspace idle timeout | Product or an explicitly authorized administrator within bounds | Access to this workspace after inactivity here |

### Dry run · one phone, two workspaces

Mira signs into the mobile app at 09:00 and authenticates with North's SSO. Her product session can last 30 days. South accepts that product session. North initially permits 24 hours between SSO checks.

1. At 16:00 North's authorized security administrator changes its limit to four hours through the product's settings page. The product validates the administrator's specific permission and allowed range, records the change and publishes a new revision.
2. At 16:01 Mira opens North. Seven hours have elapsed since verified authentication. The SDK requires fresh North SSO before allowing protected work. It does not start a new four-hour grace period at 16:00.
3. Mira can still open South. Activity in South never resets North's idle clock. If she completes North SSO at 16:05, North accepts that evidence until 20:05 at the latest, subject to the remaining checks.
4. A background token refresh does not count as user activity or recent authentication. The original mobile deadline still applies. A provider can end the session sooner.

### Enforcement and acceptance

- For each protected operation resolve the current applicable revision, including on existing sessions and workspace switches. Recheck before updating last activity. At the exact deadline require reauthentication. A change applies on the next decision after publication. In-flight work follows the existing release contract.
- Model a product default separately from a hard maximum. Workspace settings can vary within the product's permitted range but cannot extend the underlying session, bypass strict SSO or relax identity freshness. Reject invalid settings on write. Never revive expired or revoked evidence by relaxing a setting.
- Distinguish a missing override, unavailable policy store, unsupported client and required reauthentication. If fresh authentication or per-workspace activity cannot be proven for a client, refuse that policy configuration. Do not guess from token issuance or a device label.
- Audit authorization to change policy, the actor, scope, previous and new values, revision and outcome. The product owns its settings workflow. Use the same TS and Go fixtures for concurrent edits, existing sessions, expiry boundaries, cross-workspace activity, refresh, unavailable policy and unauthorized updates.

## Choose the scope before the operation

| Intent | Command | Other access |
| --- | --- | --- |
| Remove a person from North | Existing membership removal | Other workspaces survive |
| End all existing mobile client sessions | Revoke by verified client within one product and environment | Web, desktop and other client sessions survive |
| Sign out a lost phone | Revoke one session | Other devices survive |
| Sign out of this product everywhere | Revoke all product sessions | Other products survive |
| Disable a directory account | Provider and directory lifecycle | Applies according to directory scope |

```mermaid
sequenceDiagram
  participant Op as Operator
  participant SDK as SDK
  participant DB as Session store
  participant Mobile as Phone
  Op->>SDK: Revoke the mobile client
  SDK->>DB: Commit client generation and audit
  DB-->>SDK: New revision
  SDK-->>Op: Local barrier active
  Mobile->>SDK: Present earlier session
  SDK->>DB: Read bound and current generations
  DB-->>SDK: Mismatch
  SDK-->>Mobile: Refuse and require new sign-in
```

## Revoke sessions for one client

An explicitly authorized product operator can use `revokeByClient` or `RevokeByClient` to end every existing session for a registered client across users and workspaces in one product and environment. The selector is a trusted client registration. A device label, user agent or caller-supplied channel cannot establish which sessions belong to it. Workspace administration alone is insufficient.

**Enforcement** Atomically advance the client session generation with durable audit and an idempotency receipt. Bind sessions to the generation at sign-in. Check it on every protected request and refresh alongside individual and subject revocation. A login begun before the cutoff must not complete under the new generation without fresh authentication. Replaying a completed command with the same key must preserve sessions established afterward.

**Incident walkthrough** An operator revokes Ledger production's mobile client at noon. The next protected call from any earlier mobile session is refused, including a token refreshed from an earlier session. Ledger web, Ledger staging and Support mobile remain usable. A fresh mobile sign-in after noon is allowed. Temporarily disabling new sign-ins is a separate policy decision.

Qualification covers concurrent sign-in and refresh, authorization, audit failure, replay and isolation. The bound profile uses verified client and session-family evidence for the durable local cutoff. Account-wide provider logout has a wider scope than this command.

## Revoke one agent credential

**Later-phase requirement** An operator with explicit permission can revoke credential A while preserving the agent, memberships and credential B. The scope is the credential. Every instance sharing A is affected. This concerns agent authentication, separate from third-party integration secrets.

**Behavior** Bind the action to the product, environment, agent and immutable credential identifier. Authorize the operator, persist intent and block further use locally. Request issuer-side invalidation and track its outcome separately. On an ambiguous response keep the local block and reconcile. Repeating the same operation is safe. Audit the actor, target, identifier and outcome without credential material.

| Reporting agent after A is revoked | Expected result |
| --- | --- |
| New sign-in with A | Refuse access. Confirm issuer-side rejection before reporting upstream completion |
| Earlier token or refreshed session bound to A | Deny on the next protected check once the local block commits |
| Valid credential B for the same agent | Continue under existing authorization policy |
| Token with no trustworthy credential binding | Refuse the selective revocation profile until adequate binding is available |

**Proof required** Test two keys for one logical agent and a request crossing TS and Go backends. Removing a key at the issuer alone does not demonstrate that earlier access tokens stop working. Require verified credential lineage or independently identifiable workload identities mapped to the same logical agent. Never use the issuer's token signing key ID as the agent credential ID. Reject incompatible configurations before activation.

## Session port

Session records are scoped by product, environment, issuer and subject. The public management ID identifies the family. The opaque handle authenticates the client. A session page contains management IDs, verified client IDs, timing and optional revocation status, with no handles or provider credentials.

| Operation | TypeScript | Go |
| --- | --- | --- |
| Start or advance a headless flow | `auth.signIn.begin`, `auth.signIn.advance` | `auth.SignIn().Begin`, `auth.SignIn().Advance` |
| Authenticate the handle on an incoming request | `auth.authenticate` | `auth.Authenticate` |
| Read one page of sessions | `auth.sessions.list` | `auth.Sessions().List` |
| Refresh a bound credential | `auth.sessions.refresh` | `auth.Sessions().Refresh` |
| Revoke a family, a subject or a registered client | `revoke`, `revokeAll`, `revokeByClient` on `auth.sessions` | `Revoke`, `RevokeAll`, `RevokeByClient` on `auth.Sessions()` |

Pass a fresh principal to session management. Self-service requires verified ownership. Cross-account and client-wide commands require explicit product authority. A workspace owner gains no additional disclosure permission. Reuse the same idempotency key for a retry of the same operation.

### Enforce the committed cutoff

1. Establish a session at a proven login boundary. Store the current subject generation. Bind later tokens to that same session through verified issuer evidence or a server-managed session credential.
2. For one device mark its record revoked. For all devices atomically increment the subject generation. Commit the local change with a durable audit outcome. Coordinate registration against revocation so a stale login cannot register at the new generation.
3. On every protected request and refresh, read the authoritative session and subject state. Deny revoked, expired or older generations. Fail unavailable on storage failure. An already authorized operation may finish.
4. Keep the local block active independently of issuer availability and cleanup. Reauthentication issues a new family under current policy. Revoking a rotated predecessor at the pinned issuer can leave its successor usable.

**Key constraint** A standalone access token without a proven session binding cannot safely support immediate per-device revocation. A freshly issued token after refresh can belong to an old sign-in. Token issue time alone cannot distinguish the two. Require proven family continuity or a backend-managed session. Reject incompatible configurations at setup, including upgrades.

**Combined removal** If explicitly requested and separately authorized, journal both steps. Block target workspace access first, apply the product revocation barrier, reconcile the graph mutation and report each outcome. Never report atomic cross-system success or undo a revocation during recovery.

The session status confirms the local cutoff and reports `providerCleanup` separately. `confirmed` covers known refresh grants in the cutoff's cohort. `pending` means the same operation or a maintenance call can continue cleanup. `unknown` means a provider response to a refresh rotation was lost, so revoking the predecessor cannot establish the fate of the successor. Every status keeps the local cutoff in force. Fresh sign-ins and unaffected families remain independent.

`sessions.retryProviderCleanup(actor, clientId, { signal })` and `Sessions().RetryProviderCleanup(ctx, actor, clientID)` process one bounded batch for a registered client. The caller needs separate product authorization for that client. Providers receive the exact sealed refresh credential through the issuing client's OAuth revocation endpoint. Deploy `contracts/persistence/bindings/0003.sql` with the matching database grants before enabling this runtime.

### Provider cleanup after a cutoff

The SDK separates two facts. A committed barrier establishes which requests Heimdall will refuse. A second result records whether the SDK could retire the affected grants at the issuer. These results can differ when a refresh request completes upstream and its reply is lost.

```mermaid
sequenceDiagram
    participant Product
    participant SDK as Heimdall SDK
    participant DB as PostgreSQL
    participant ID as ZITADEL
    Product->>SDK: Authorized revoke with operation key
    SDK->>DB: Commit cutoff and scoped receipt
    DB-->>SDK: Durable revision
    Note over DB: All replicas refuse affected families
    SDK->>DB: Read matching pre-cutoff refresh grants
    alt Latest replacement is available
        SDK->>ID: Revoke using the registered client
        ID-->>SDK: Result for this grant
        SDK->>DB: Record confirmed result or pending retry
    else Refresh reply was lost
        SDK->>DB: Keep the uncertainty visible
    end
    SDK-->>Product: Local status and provider cleanup status
```

A refresh can be in flight when revocation commits. The worker records any received successor in encrypted storage against that exact reservation before completing the rotation. The cutoff prevents a late result from reopening the family. A successful response for an old token cannot prove the successor was retired. A retry uses the original operation's scope and revision so it preserves logins created after the cutoff. Client maintenance requires separate authorization and durable audit.

See [[guides/v06-identity|the integration guide]] for the three cleanup outcomes and examples in all SDK entry points.

## Member directory

The candidate exposes authorized workspace membership pages and optional display-name enrichment. Configure the human-only profile for the current bound identity deployment. Mixed human and agent directories require trusted agent bindings in the later agent phase. Products choose how to search, filter, sort and present directory data.

### What should a product store?

| Data | Authoritative source | Product integration |
| --- | --- | --- |
| Human account, login, verified email and display name | ZITADEL | Request permitted fields on demand |
| Agent identity | Verified agent registration and its provider binding | Reference the logical agent once, regardless of instance count |
| Current membership, assigned roles and ownership | OpenFGA | Ask Heimdall for scoped membership. Never infer access from a profile |
| Enrollment history, operation times and revocations | Applicable lifecycle and audit records | Read only with suitable authorization and retention coverage |
| Pending invitations, staff records, preferences and custom labels | Product | Store only the application-specific data that is needed |

**Default integration** A product can render a member picker without a local users table. Use an opaque stable principal reference or the complete verified identity key. For humans the key is issuer plus subject. Keep principal type and product, environment and workspace boundaries explicit. Never join on email, display name or a mutable login. Do not equate one user in an identity organization with a member of every workspace using that organization.

**Example** A document stores its workspace and creator reference. For a staff feature, the product may additionally store a row keyed by workspace and principal reference containing an employee number and department. It does not need a copy of names, emails, password hashes, agent credentials or roles. If Mira changes her name, a fresh authorized profile read reflects it. If she leaves, historical documents retain their creator reference without giving her access. A deleted account can appear as an unavailable identity.

### Fetch a page of authorized members

Enable the directory on the managed runtime with `membershipDirectory` in TypeScript or `Options.MembershipDirectory` in Go. Set the workspace permission name declared in the product manifest. Configure the same active cursor key ID and 32-byte keys on replicas that share pages. Retain a previous key for the remaining cursor lifetime during rotation.

Use `humanOnly: true` or `HumanOnly: true` for deployments that admit only human members. For mixed deployments, supply `resolveKind` or `ResolveKind` backed by trusted identity bindings and logical agent registrations. A registration must have one graph identity across its instances and credentials. Unknown kind and lookup failure make the page unavailable.

For display names, also configure the ZITADEL reader with a separate manifest permission and a workspace-scoped service credential supplier. The SDK requests the human profile by its verified provider subject and returns only the permitted display name. A missing profile has no display-name field. An empty display name remains an empty string. Omit `include` to avoid profile requests.

```typescript
const page = await tenant.memberships.list(actor, {
  include: ["displayName"], limit: 25, cursor, signal,
})
```

```go
page, err := tenant.Memberships().List(ctx, actor, heimdall.MemberQuery{
    Include: []string{"displayName"}, Limit: 25, Cursor: cursor,
})
if err != nil { return err }
```

Heimdall verifies the caller, workspace, applicable SSO and directory permission on each page. The opaque continuation binds the caller, product, environment, workspace, requested fields, page size, model, manifest and policy revision. Its lifetime is 15 minutes from the first page. Check current membership and assigned roles against OpenFGA. Include owners even without a separate member tuple. A temporary delegation alone does not make an agent a member.

Return stable principal references, type, direct roles and current membership status. Verify field access before fetching optional attributes. Distinguish unavailable enrichment from an empty value. An authorization failure cannot produce a successful empty list. Record directory access in durable audit.

The page contains `items` and a continuation. Follow the continuation even when a page is empty. Heimdall reads live relationships on each request. Stable data yields one result per principal across the traversal. Changes to ownership or membership between pages can change the observed set. A blocked workspace or a changed workspace revision during the request prevents release of that page.

### When a product needs richer queries

A product can group a page by role or join it to its own employee profiles by principal reference. Sorting a single page does not sort the entire directory. If the product needs a globally ranked search across names, departments and roles, it owns the query, pagination and any index it chooses to maintain. Heimdall provides no search infrastructure.

A product index can suggest candidate IDs. Before exposing results or counts, the backend must enforce current workspace membership, directory access and field visibility through Heimdall. A stale index entry never grants access. Test removal between pages, revoked reader permissions, copied cursors and an unavailable identity provider in both SDKs.

## D3 · Immediate revocation for every enabled profile

The [[review/contracts/provider-trial|local provider results]] show why this pin requires backend-bound sessions and independent credential slots. Deleting a provider session still allowed refresh. Removing one key left old machine tokens active.

Every authorization decision and refresh starting after an authoritative revocation commits must refuse the revoked scope. An operation authorized before the cutoff may finish. No profile may rely on token expiry, a cached positive decision or a polling interval to enforce revocation. If authoritative state is unavailable, fail closed.

| Profile | Required evidence |
| --- | --- |
| Browser, native and CLI | Bind the credential to a revocable session and its refresh family. Require a backend-bound session if the issuer cannot prove continuity |
| Bearer API, including upgrades | Verify the applicable revocation state on every use. Reject standalone tokens that cannot be reliably linked to required revocation scopes |
| Agent or delegated execution | Verify credential lineage, execution binding and live grant ancestors. Revoking one key must leave independent sibling keys usable |
| Enterprise workspace | Enforce the same barriers plus current workspace policy, required SSO evidence and authentication age |

Check all applicable barriers, including product, verified client, principal, session, credential and grant. Bind refresh and registration to the same cutoff. A refresh cannot turn revoked authority into a new session. Independent provider changes cannot be detected before the provider exposes them. If the issuer cannot supply the required authoritative signal, refuse the affected profile. Local revocation never waits for upstream cleanup.

**Upgrade rule** Inventory v0.5.0 clients and active sessions. Establish verifiable bindings or require reauthentication. Drain older readers that could bypass the checks before enabling traffic. Block activation of any incompatible profile. Never restore a weaker path on rollback.
