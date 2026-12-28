---
title: Native apps and CLIs
---

Create a separate public authorization-code client for each native app and CLI in the product’s ZITADEL project. Register the exact callback, require S256 PKCE and enable refresh. Set absolute and idle time limits for each client.

## Create a PKCE pair

Use the PKCE helpers in SDK 0.7.0 or later on Node.js and Go clients. Each call creates a fresh verifier and S256 challenge. In Effect each execution creates a new pair. Run it once per attempt and retain that pair through the callback. The device sends the challenge first. Your backend uses the same browser binding and latest sign-in reference when the device returns with the callback and verifier. The examples show both sides for password sign-in.

```typescript
import { createPKCE, type BoundIdentity } from "@techsavvyash/heimdall-sdk";
import { createPKCE as makePair } from "@techsavvyash/heimdall-sdk/effect";

export function beginAttempt() {
  return createPKCE();
}

export const beginAttemptEffect = makePair();

// Backend handlers
type Binding = { clientId: string; browserBinding: string };

export function beginDevice(
  auth: BoundIdentity, binding: Binding, codeChallenge: string, signal: AbortSignal,
) {
  return auth.signIn.begin(
    { ...binding, intent: "sign-in", method: "password", codeChallenge }, { signal },
  );
}

export function finishDevice(
  auth: BoundIdentity, binding: Binding, ref: string,
  callbackUrl: string, verifier: string, signal: AbortSignal,
) {
  return auth.signIn.advance(
    { ...binding, ref, step: "callback", callbackUrl, verifier }, { signal },
  );
}
```

```go
import (
    "context"

    h "github.com/techsavvyash/heimdall/sdk/go"
)

func beginAttempt() (h.PKCE, error) {
    return h.NewPKCE()
}

// Backend handlers
func BeginDevice(ctx context.Context, auth *h.Client,
    clientID, binding, challenge string,
) (h.SignInProgress, error) {
    return auth.SignIn().Begin(ctx, h.SignInBegin{
        ClientID: clientID, BrowserBinding: binding, Intent: "sign-in",
        Method: "password", CodeChallenge: challenge,
    })
}

func FinishDevice(ctx context.Context, auth *h.Client,
    clientID, binding, ref, callbackURL, verifier string,
) (h.SignInResult, error) {
    return auth.SignIn().Advance(ctx, h.SignInAdvance{
        ClientID: clientID, BrowserBinding: binding, Ref: ref,
        Step: "callback", CallbackURL: callbackURL, Verifier: verifier,
    })
}
```

Use `pair.codeChallenge` or `pair.CodeChallenge` at begin. Keep `pair.verifier` or `pair.Verifier` off the URL and out of logs. For an external authorization server, use `code_challenge_method=S256` and supply `code_verifier` only at the token endpoint. See [OAuth and PKCE](identity/oauth) for protecting a resource with the resulting token.

## Complete sign-in

1. The device generates a fresh PKCE verifier, for example 32 cryptographically random bytes encoded as unpadded base64url. Hash the ASCII verifier with SHA-256 and encode the digest as unpadded base64url. Supply only this `codeChallenge` when beginning sign-in. Keep the verifier in the device process.
2. Open the product's sign-in page in the system browser using an opaque product attempt reference. The product backend drives the [password or SSO steps](identity/browser). The SDK binds the authorization request, generates the OIDC state and nonce and sends the S256 challenge to ZITADEL.
3. Receive the issuer callback at that app's exact registered redirect. For local development, use separate `http://127.0.0.1:<port>/callback` listeners for native and CLI clients. The device returns the callback URL and original verifier to the product backend through the corresponding attempt. The backend submits `step: "callback"` with the latest reference, browser binding and verifier to Heimdall.
4. Store the issued opaque handle in the device's OS-protected storage, scoped to the product and client. The SDK keeps provider access and refresh tokens in encrypted backend storage.

```mermaid
sequenceDiagram
  participant Device
  participant Browser
  participant Product
  participant Issuer as ZITADEL
  Device->>Product: Begin with S256 challenge
  Device->>Browser: Open product sign-in
  Browser->>Product: Submit the current step
  Product->>Issuer: Verify login and bind authorization code
  Browser->>Device: Visit the registered callback
  Device->>Product: Return callback and verifier
  Product->>Issuer: Redeem and verify
  Product-->>Device: Opaque session credential
```

## Refresh or sign out

Serialize refresh for each session. Keep the handle in the platform’s protected storage and replace it only after a confirmed refresh. If the outcome is ambiguous, require a new sign-in. For logout, [revoke the session](identity/sessions) on your backend and clear the device credential.

Your application handles app links, the system browser and keychain integration. Keep the client secret for the web backend out of device builds.
