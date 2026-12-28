---
title: Client permissions
---

The same person can hold an editing role and sign in through a read-only
integration. Heimdall checks their current workspace authority within the
calling application's ceiling. An allow requires both. When enterprise
sign-in applies, the principal must also satisfy the workspace's current SSO
policy.

| Deployment | TypeScript | Go |
| --- | --- | --- |
| Direct human clients with bound sessions | `RuntimeOptions.clientPolicies` | `Options.ClientPolicies` |
| Clients for agents or verified tasks | `RuntimeOptions.authority.clients` | `Options.Authority.Clients` |

Choose one registry for the deployment. The direct registry covers every
registered human client from the identity configuration and accepts only the
`human` principal kind and `independent` mode. Use the authority registry when
the deployment also needs verified task bindings. See [agent setup](agents/setup) and [delegation](agents/delegation).

When your API receives an external access token, add [OAuth resource checks](identity/oauth) to enforce the caller’s grant alongside the sign-in client’s policy.

## Restrict one integration

Configure each entry with the exact provider client ID. The following wired
options assume the identity configuration has two human clients and the
manifest declares `document.read` and `document.publish`. The web client can
exercise all declared business permissions its principal currently holds. The
integration can exercise only `document.read`. Give either application
separate entries in `administration` or `Administration` for the SDK
administrative operations it needs.

```typescript
import type { RuntimeOptions } from "@techsavvyash/heimdall-sdk";

export function withDocumentClients(
  base: RuntimeOptions,
  webClientId: string,
  integrationClientId: string,
): RuntimeOptions {
  return {
    ...base,
    clientPolicies: [
      {
        clientId: webClientId,
        principals: ["human"],
        modes: ["independent"],
        allGranted: true,
      },
      {
        clientId: integrationClientId,
        principals: ["human"],
        modes: ["independent"],
        permissions: [{ permission: "document.read" }],
      },
    ],
  };
}
```

```go
package documents

import heimdall "github.com/techsavvyash/heimdall/sdk/go"

func WithDocumentClients(
    base heimdall.Options, webClientID, integrationClientID string,
) heimdall.Options {
    base.ClientPolicies = []heimdall.ClientPolicy{
        {
            ClientID: webClientID, Principals: []string{"human"},
            Modes: []string{"independent"}, AllGranted: true,
        },
        {
            ClientID: integrationClientID, Principals: []string{"human"},
            Modes: []string{"independent"},
            Permissions: []heimdall.ClientRule{{Permission: "document.read"}},
        },
    }
    return base
}
```

A workspace rule uses the declared workspace permission name. A resource rule
supplies `resourceType` or `ResourceType` and the permission declared on that
type. The resource check also needs the concrete record. Unknown clients,
unknown rule targets, and duplicate rules fail closed.

## Require a granted scope

Set `requiredScope` in TypeScript or `RequiredScope` in Go on an explicit
business rule for a direct, independent human client. Leave `allGranted` or
`AllGranted` disabled for that client. The SDK checks an exact,
case-sensitive match against the scopes returned by authenticated introspection
of that access token. The originating client comes from verified client
evidence. The audience identifies the API receiving the token. Requested
scopes, headers, and fields from an ID token carry no application permission.

A scope requirement can narrow a client rule. Current workspace membership and
permission still have to allow the operation. Missing scope evidence denies
that rule. A malformed scope response fails identity verification.
Ordinary sign-in scopes such as `openid`, `profile`, and `offline_access` are
ineligible as application scope requirements.

For example, requesting `report.read` is insufficient if introspection returns only `openid`. The rule will deny the request. Check what your issuer actually returns after sign-in and refresh.

[Enforce the permission in your handler](access/permissions)
