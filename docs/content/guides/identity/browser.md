---
title: Browser sign-in
---

Add sign-in to your own pages with three backend handlers. First register a confidential web client with an exact callback, such as `https://docs.example.com/auth/callback`. Configure the client and Login API credential in [TypeScript](sdk/typescript) or [Go](sdk/go).

## Connect your routes

| Product route | What your backend does |
| --- | --- |
| `GET /sign-in` | Start an attempt for the configured client. Render the step returned by Heimdall. |
| `POST /sign-in` | Check the browser binding and request origin. Submit the current step and replace its reference. |
| `GET /auth/callback` | Complete the same attempt and save the session. Check workspace access before resuming the original operation. |

## Bind the attempt to this browser

1. The product resolves the client registration and optional workspace from trusted routing. Generate a fresh browser binding from 32 random bytes encoded as unpadded base64url. Tie it to this browser with server-side attempt state or a secure HttpOnly cookie. Begin with the intent `sign-in`, `enroll` or `recover`.
2. Render the SDK's returned `step` and preserve its opaque `ref`. Guard form submissions with the browser binding, a same-origin or CSRF check and rate limits. Replace the reference after each step. For a redirect, use the URL returned by the SDK.
3. At the callback, recover the latest reference and reconstruct the absolute callback URL from the trusted configured origin and the received request. Continue the same transaction. The SDK checks callback binding, issuer, state, client, proof, expiry and replay.
4. On `completed`, retain the `clientId` and opaque `handle` in a Secure, HttpOnly, SameSite=Lax cookie or product-owned server-side session state. Keep `sessionId` available for management. The browser can then continue to the authorized product route. Cancel with `step: "cancel"`, discard stale flow state and start a fresh attempt after expiry. Keep URLs containing codes, credentials and passwords out of logs and analytics.

## TypeScript

These calls belong to the product backend. Recover `binding` and `ref` from the current attempt at each handler.

```typescript
import type { BoundIdentity } from "@techsavvyash/heimdall-sdk";

type FlowBinding = { clientId: string; browserBinding: string };

export function begin(auth: BoundIdentity, binding: FlowBinding, signal: AbortSignal) {
  return auth.signIn.begin({ ...binding, intent: "sign-in", method: "password" }, { signal });
}

export function password(
  auth: BoundIdentity, binding: FlowBinding, ref: string,
  identifier: string, password: string, signal: AbortSignal,
) {
  return auth.signIn.advance(
    { ...binding, ref, step: "password", identifier, password }, { signal },
  );
}

export function complete(
  auth: BoundIdentity, binding: FlowBinding, ref: string, callbackUrl: string, signal: AbortSignal,
) {
  return auth.signIn.advance({ ...binding, ref, step: "callback", callbackUrl }, { signal });
}
```

## Go

These helpers cover the same password flow. Inspect the returned step before rendering a form or following a redirect. Persist the new reference and binding with the current attempt.

```go
package documents

import (
    "context"

    heimdall "github.com/techsavvyash/heimdall/sdk/go"
)

func Begin(ctx context.Context, auth *heimdall.Client,
    clientID, binding string,
) (heimdall.SignInProgress, error) {
    return auth.SignIn().Begin(ctx, heimdall.SignInBegin{
        ClientID: clientID, BrowserBinding: binding, Intent: "sign-in", Method: "password",
    })
}

func Password(ctx context.Context, auth *heimdall.Client,
    clientID, binding, ref, identifier, password string,
) (heimdall.SignInResult, error) {
    return auth.SignIn().Advance(ctx, heimdall.SignInAdvance{
        ClientID: clientID, BrowserBinding: binding, Ref: ref, Step: "password",
        Identifier: identifier, Password: password,
    })
}

func Complete(ctx context.Context, auth *heimdall.Client,
    clientID, binding, ref, callbackURL string,
) (heimdall.SignInResult, error) {
    return auth.SignIn().Advance(ctx, heimdall.SignInAdvance{
        ClientID: clientID, BrowserBinding: binding, Ref: ref, Step: "callback",
        CallbackURL: callbackURL,
    })
}
```

## After sign-in

For example, a checkout page can resume once the [current workspace check](access/permissions) succeeds. On a stale or cancelled attempt, start over. For sign-out, [revoke the session](identity/sessions) and clear the product cookie.

See the complete [TypeScript routes](https://github.com/techsavvyash/heimdall/blob/sdk/go/v0.6.0/examples/ledger/documents/server.mjs) or [Go handlers](https://github.com/techsavvyash/heimdall/blob/sdk/go/v0.6.0/examples/support/cmd/documents/main.go).
