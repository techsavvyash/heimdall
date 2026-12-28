---
title: OAuth and PKCE
---

Use this flow when a client presents an OAuth access token to your API, such as a hosted MCP endpoint. Your backend can check a workspace permission without turning the bearer token into a login session. For a device signing in directly to your product, follow [native apps and CLIs](identity/devices).

> Available in [Heimdall 0.7.0](operations/releases) for Go, TypeScript and Effect. [Upgrade both SDKs](operations/upgrade) before enabling OAuth resource checks.

## Check your issuer first

The authorization server must require [S256 PKCE](https://www.rfc-editor.org/rfc/rfc7636.html) for public clients and issue an access token specifically for your [resource URL](https://www.rfc-editor.org/rfc/rfc8707.html). Send the same `resource` on both the authorization request and the token exchange. A resource server cannot tell from a bearer token whether the issuer checked PKCE.

**ZITADEL 4.19.4** handled native sign-in and rejected a wrong verifier in our test. Its tested project configuration omitted the requested URL from the access token and introspection audiences. Heimdall rejects those project tokens at a protected URL. You can keep ZITADEL for sign-in and configure a compatible authorization server for this API. Verify your issuer's actual responses before enabling the integration.

| The product supplies | Heimdall checks |
| --- | --- |
| A fixed API URL and trusted issuer configuration | The exact issuer and a single matching audience, including the path |
| An allowed OAuth client and its registered [sign-in client](access/clients) | The verified calling client and the sign-in client's existing limits |
| A trusted consent lookup | A current bound human session, local subject and one workspace |
| A route or tool mapped to a declared permission | The required OAuth scope and current workspace access, including SSO policy |

## Follow one request

A user lets a desktop client read documents in Acme. A token for `https://api.example/mcp` with `documents.read` can authorize `document.read` only if the user still has that permission in Acme. The same token cannot publish documents or read another workspace, even if the user owns both.

```mermaid
sequenceDiagram
  participant C as OAuth client
  participant S as Authorization server
  participant P as Product API
  participant H as Heimdall SDK
  participant L as Product consent lookup
  participant F as OpenFGA
  C->>S: Authorize with resource and S256 challenge
  S-->>C: Redirect with code and state
  C->>S: Exchange code with verifier and resource
  S-->>C: Access token
  C->>P: Bearer token and requested operation
  P->>H: Authenticate for the fixed URL
  H->>S: Introspect the token
  H->>L: Resolve the exact grant
  L-->>H: Linked session and workspace
  H-->>P: Restricted actor
  P->>H: Require document.read in Acme
  H->>S: Confirm the grant is still active
  H->>F: Check current workspace access
  H->>S: Recheck before returning an allow
  H-->>P: Decision
```

### Link the grant to a session

At consent, establish which verified local human, bound session, client and workspace the user approved. Finalize the link through a trusted backend token exchange or an authenticated issuance event that identifies the exact token. The backend must have evidence connecting that token to this consent. If the client alone receives the token and the issuer supplies no trusted correlation, this profile cannot establish the link.

- Look up the **entire** `OAuthGrant`. It includes product, environment, issuer, external subject, resource, OAuth client, token ID (empty if absent), token digest, sign-in issuer and sign-in client. The digest is lowercase hex SHA-256 over the exact access token. A replacement token needs its own verified link.
- Return `{ clientId, handle, subject, workspaceId }` from trusted storage. Here `subject` is the local sign-in subject. When both issuers are identical, the subjects must match. Protect the handle like a session secret. Keep it out of client responses, logs and URLs.
- Return `null` in TypeScript or `nil, nil` in Go for missing or revoked consent. Report lookup failures as errors. Never infer consent from an email address, a subject alone, a request field or a browser cookie.

### Configure and enforce

Start with the [bound SDK setup](sdk/index) and [client policies](access/clients). Map the OAuth client `desktop` to the registered sign-in client. Attach the returned options when constructing your SDK. Keep the resource constant on the server. Extract one bearer from the Authorization header and use your own route to choose the workspace and permission.

#### TypeScript and Effect

```typescript
import { Effect } from "effect";
import { Heimdall, HeimdallError } from "@techsavvyash/heimdall-sdk/effect";
import type {
  Heimdall as PromiseClient, OAuthResourceOptions, RuntimeOptions,
} from "@techsavvyash/heimdall-sdk";

const resource = "https://api.example/mcp";

export function withOAuth(
  base: RuntimeOptions, sessionClientId: string,
  clientSecret: (signal: AbortSignal) => Promise<string>,
  resolveSession: OAuthResourceOptions["resolveSession"],
): RuntimeOptions {
  return {
    ...base,
    oauth: {
      resource, format: "opaque",
      authorizationServer: {
        issuer: "https://auth.example",
        introspectionEndpoint: "https://auth.example/introspect",
        clientId: "documents-api", clientSecret,
      },
      clients: [{
        clientId: "desktop", sessionClientId,
        permissions: { "document.read": "documents.read" },
      }],
      resolveSession,
    },
  };
}

export const requireRead = (accessToken: string, workspaceId: string) =>
  Effect.gen(function* () {
    const auth = yield* Heimdall;
    if (!auth.oauth) return yield* Effect.fail(new HeimdallError("invalid_argument"));
    const actor = yield* auth.oauth.authenticate({ resource, accessToken });
    const tenant = yield* auth.tenant(workspaceId);
    yield* tenant.require(actor, "document.read");
  });

export async function requireReadPromise(
  auth: PromiseClient, accessToken: string, workspaceId: string, signal: AbortSignal,
) {
  if (!auth.oauth) throw new HeimdallError("invalid_argument");
  const actor = await auth.oauth.authenticate({ resource, accessToken }, { signal });
  await auth.tenant(workspaceId).require(actor, "document.read", { signal });
}
```

#### Go

```go
import (
    "context"

    h "github.com/techsavvyash/heimdall/sdk/go"
)

const resource = "https://api.example/mcp"

func WithOAuth(
    base h.Options, sessionClientID string,
    secret func(context.Context) (string, error),
    resolve func(context.Context, h.OAuthGrant) (*h.OAuthSessionLink, error),
) h.Options {
    base.OAuth = &h.OAuthResourceOptions{
        Resource: resource, Format: "opaque",
        AuthorizationServer: &h.OAuthAuthorizationServer{
            Issuer: "https://auth.example",
            IntrospectionEndpoint: "https://auth.example/introspect",
            ClientID: "documents-api", ClientSecret: secret,
        },
        Clients: []h.OAuthResourceClient{{
            ClientID: "desktop", SessionClientID: sessionClientID,
            Permissions: map[string]string{"document.read": "documents.read"},
        }},
        ResolveSession: resolve,
    }
    return base
}

func RequireRead(ctx context.Context, auth *h.Client, token, workspace string) error {
    if auth.OAuth() == nil {
        return h.ErrInvalidArgument
    }
    actor, err := auth.OAuth().Authenticate(ctx, h.OAuthCredential{
        Resource: resource, AccessToken: token,
    })
    if err != nil {
        return err
    }
    return auth.Tenant(workspace).Require(ctx, actor, "document.read")
}
```

Use a fresh actor for each request and retry. Only direct workspace `can` and `require` checks accept this actor. Use `actor.oauth` or `actor.OAuth()` for the verified OAuth client, scopes and workspace. The underlying session's client and scopes remain separate. A scope required by the sign-in client's own policy must also be present on that session.

## Token and failure handling

- Use HTTPS in production. Configure one URL per runtime. The issuer's introspection endpoint and signing keys must share its origin. Omitting `authorizationServer` uses the discovered sign-in issuer and the deployment's introspection credentials.
- **Opaque tokens** require an endpoint that accepts access tokens only. It must reject ID tokens, refresh tokens and other credentials. The opaque format excludes dots. The issuer must accept authenticated [introspection](https://www.rfc-editor.org/rfc/rfc7662.html) with HTTP Basic and return `active`, `iss`, `sub`, `client_id`, `aud`, `exp`, `token_type: Bearer` and the granted `scope`. Missing scopes grant no operations.
- **JWTs** are the default. Supply `jwksUri` or `JWKSURI` for a separate issuer. Use RS256 [JWT access tokens](https://www.rfc-editor.org/rfc/rfc9068.html) with `typ: at+jwt`, a key ID, `iat`, `jti` and `client_id`. Heimdall verifies the signature and compares the claims with live introspection. Sender-constrained tokens, actor chains and rich authorization details require other verification and are rejected.
- Budget for three introspection calls and three consent reads for authentication plus one successful check. The SDK repeats both checks before evaluating permissions and before returning an allow. Revoking the grant, removing the link or revoking the linked session blocks subsequent access. Revoking the grant alone leaves the user's own session intact.
- Fail closed on every error. An invalid or revoked credential yields `unauthenticated`. Missing permission or scope yields `forbidden` from `require`. An unavailable provider or consent store blocks work. Preserve cancellation and retry only with a fresh authentication.

If the final recheck fails after an authorization allow has been recorded, Heimdall blocks the operation and emits a separate authentication failure with the same `requestId`. Correlate the two events in your [SIEM](operations/audit). Only proceed when the SDK call itself succeeds.

For a hosted MCP endpoint, your application serves [protected resource metadata](https://www.rfc-editor.org/rfc/rfc9728.html), sends the HTTP challenge and maps tools to permissions. Keep the bearer inside this API and its configured introspection exchange. Use separately authorized credentials for downstream services.
