---
title: Native apps and CLIs
---

Create a separate public authorization-code client for each native app and CLI in the product’s ZITADEL project. Register the exact callback, require S256 PKCE and enable refresh. Set absolute and idle time limits for each client.

## Complete sign-in

1. The device generates a fresh PKCE verifier, for example 32 cryptographically random bytes encoded as unpadded base64url. Hash the ASCII verifier with SHA-256 and encode the digest as unpadded base64url. Supply only this `codeChallenge` when beginning sign-in. Keep the verifier in the device process.
2. Open the product's sign-in page in the system browser using an opaque product attempt reference. The product backend drives the SDK flow. The SDK binds the authorization request, generates the OIDC state and nonce and sends the S256 challenge to ZITADEL.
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
