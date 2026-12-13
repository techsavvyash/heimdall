---
title: "Clients and permission checks"
aliases:
  - design/explorations/v06/access
---

[[review/index|Review]]  /  [[review/authorization/index|Section overview]]

## Separate entry points, shared authorization

This chapter covers the human client path. Read [[review/identity/agents|agent authority]] and the [[review/contracts/providers|compatibility matrix]] for machine identities and explicit execution modes.

Today a tenant exposes roles, can and require. A role name alone cannot describe the effective permissions of an actor using a restricted client. Add permissions for a UI and checkPermissions for a set of named decisions. Keep require at the point of action.

```mermaid
flowchart TD
  Q[Requested actions] --> G{Identity and scope valid?}
  G -->|No| F[Refusal or error]
  G -->|Yes| C[Apply verified client ceiling]
  C --> L[Local denials]
  C --> B[Batch remaining graph checks]
  B --> V{Every result accounted for?}
  V -->|No| F
  V -->|Yes| A[Persist individual decisions]
  L --> A
  F --> A
  A --> R[Return complete result or error]
```

### Product configuration

Illustrative extension to the existing client registry. Map logical names to exact provider IDs in deployment configuration. Permission names are product-defined. An explicit full ceiling still requires a human grant.

```yaml
clientPolicy:
  web:
    providerClientId: editor-web
    ceiling: allGranted
  integration:
    providerClientId: editor-reader
    ceiling: [document.read, document.draft]
    scopePermissions:
      read: [document.read]
      draft: [document.draft]
```

Reject unknown permission names, duplicate provider IDs, ambiguous mappings and unknown clients in enforced mode. Map only granted, verified scopes. A client with a scope map and no matching scopes gets no mapped permissions. Ordinary login scopes never create application permissions.

### Proof before policy

1. Verify issuer, signature or authoritative token status, expiry, human subject and intended API audience. The audience identifies the recipient. It cannot identify the calling client.
2. Verify the originating client using an access-token claim with proven provider semantics or authenticated introspection bound to the same token. Reject conflicting evidence. Never trust a header, request body, ID token from another flow or the credential used by the API for introspection.
3. Return an SDK-created principal with read-only client context. Browser sessions preserve this binding across requests. Re-evaluate policy on changes. Require a fresh login if a legacy session lacks required evidence.
4. Require active workspace, membership and applicable SSO evidence. Intersect the authorized action with client ceiling and mapped scopes. For a record, also enforce its resource policy. Apply the same restrictions to discovery, roles used for decisions and administrative operations. A restricted client cannot bypass the ceiling through a membership API. Default-deny administrative actions without an explicit mapping.
5. Commit the verified client, policy revision, outcome and safe reason in audit. A client claim that failed verification is never presented as verified.

An integration calling a separate downstream API needs credentials explicitly issued for that audience and a verifiable delegation chain. Do not forward an inbound token to another resource. The execution modes cover autonomous jobs with separately authorized machine identities.

## Usage in the backend

The caller provides the bearer token and request cancellation. The backend selects the workspace. These are alternative calls for different endpoints.

```typescript
const actor = await auth.tokens.verify(token, { signal })
const tenant = auth.tenant(workspaceId)
const menu = await tenant.permissions(actor, { signal })
const decisions = await tenant.checkPermissions(
  actor, ["document.read", "document.publish"], { signal }
)
await tenant.require(actor, "document.publish", { signal })
```

```go
actor, err := auth.Tokens().Verify(ctx, token)
if err != nil { return err }
tenant := auth.Tenant(workspaceID)
menu, err := tenant.Permissions(ctx, actor)
if err != nil { return err }
decisions, err := tenant.CheckPermissions(ctx, actor,
    []string{"document.read", "document.publish"})
if err != nil { return err }
// The mutation endpoint independently checks authority.
if err := tenant.Require(ctx, actor, "document.publish"); err != nil { return err }
```

The SDK returns a sorted list of allowed workspace actions for permissions. The batch call returns ordered pairs of permission and allowed flag in input order. Keep resource actions out of a workspace snapshot. They require a concrete record. Keep role reporting distinct from effective privileges.

## Batch semantics

- Validate the entire input first. Reject unknown actions, duplicates and oversized requests. An empty request returns an empty list after authenticating and checking scope. Establish a manifest capacity and request bound using load tests.
- Evaluate client denials locally. Use higher-consistency OpenFGA batch checks for remaining items with unique correlation IDs. Split on the configured provider limit under one cancellation deadline. One SDK call can involve several network requests.
- Record a requested batch and a terminal envelope with distinct decision IDs and outcomes for every evaluated item. Preserve individual decisions for SIEM and queries. Verify the store can commit the envelope atomically or require all individual receipts before returning. A single summary count fails the [[design/audit-contract|audit contract]].
- Missing, duplicate or unexpected response IDs, a dependency error or cancellation invalidate the result. Preserve completed decisions and record incomplete work. Never return a partial list as complete. Audit failure blocks success.
- A confirmed nonmember gets no permissions. An identity or SSO failure is an error. Retry on a changed managed policy revision under the original deadline or return unavailable. Separate graph checks can observe different instants. Never cache an allow for later execution.

## Dry run

| Mira's role and client | Read | Draft | Publish |
| --- | --- | --- | --- |
| Editor, web | Allow | Allow | Allow |
| Editor, integration with read scope | Allow | Deny | Deny |
| Viewer, integration with both scopes | Allow | Deny | Deny |
| Removed member, web | Deny | Deny | Deny |

**Acceptance** Compare every item to can on a stable graph in both SDKs. Repeat with forty actions, a forced split, reordered responses, missing IDs, strict SSO and membership removal between menu load and submit. Prove client attribution against pinned ZITADEL before enabling enforcement.

**D6** Keep the sorted list and ordered per-item results. Record the effective revision in audit. Neither response authorizes a later mutation.
