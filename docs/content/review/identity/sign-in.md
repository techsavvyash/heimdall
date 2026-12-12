---
title: "Sign-in and enrollment"
aliases:
  - design/explorations/v06/identity
---

[[review/index|Review]]  /  [[review/identity/index|Section overview]]

## Product-owned screens by default

**Decision** Every product controls its first-party sign-in, sign-up, recovery and enrollment screens. No mandatory Heimdall component library or provider-hosted page. The proposed SDK exposes the next permitted step as data. The product controls layout, copy, accessibility and navigation. The provider verifies factors. Heimdall enforces policy, binds the transaction and verifies the resulting identity.

### One step at a time

| Product renders | Heimdall and the provider enforce |
| --- | --- |
| Sign-in options | Offer only configured and supported methods allowed for this workspace |
| Identifier, password or verification code form | Bind the challenge to the current flow and forward evidence through a supported provider API |
| Passkey button | Initiate a bound challenge and verify its result through the provider. The device controls its own prompt |
| Continue with Google or company SSO | Use a verified redirect and callback. The external provider controls its own credential and consent screens |
| Registration and recovery | Enforce required verification, prevent account disclosure and keep workspace grants separate |
| Success or retry | Complete only after identity, client and applicable SSO checks. Refuse expired, replayed or skipped steps |

**Dry run** A product offers email and company sign-in. North requires corporate SSO. The SDK returns only the company redirect for North. A direct password submission cannot bypass it. After the provider callback the product renders its own welcome page. The first protected request still requires workspace access.

The product backend uses the TS or Go SDK. The browser receives a short-lived opaque flow reference and safe rendering data. Bind each transition to the initiating browser, application, workspace intent and expected challenge. Keep provider session secrets and privileged login credentials server-side. Protect submissions against CSRF, replay and automated attempts. Exclude credentials and codes from logs and analytics. Do not silently fall back to another factor.

[ZITADEL’s custom OIDC login model](https://zitadel.com/docs/guides/integrate/login-ui/oidc-standard) creates a provider session and attaches it to the authorization request. Prove per-product routing, login-client privilege isolation and the complete callback flow on the pinned version. Use the product backend for these routes. No shared Heimdall login service is proposed.

## Four required enrollment policies

**Agreed requirement for both SDKs** A product sets its defaults and defines the permitted enrollment methods, assignable starting roles and mandatory sign-in rules. Authorized workspace administrators select within those bounds. Heimdall must supply the policy checks and membership operations so each product can build its own screens without writing its own enrollment engine.

| Policy | What makes someone eligible? | What it grants |
| --- | --- | --- |
| Public registration | Complete the product's required identity verification | A product account. Joining an existing workspace or starting a new one requires a separate explicit rule |
| Invitation-only | Accept a current, authorized invitation bound to the intended identity and workspace | Only the approved roles still permitted at acceptance |
| Verified domain | The organization proves control of the domain and the person presents trusted, verified evidence for that domain | Only the configured starting role in explicitly mapped workspaces |
| Enterprise provisioning | Verified SCIM directory lifecycle plus an explicit organization-to-workspace mapping | Only the mapped roles. Directory creation alone grants nothing |

**Enrollment determines who may join. Authentication determines how they sign in.** A tenant can require SAML or OIDC SSO for any enrollment path. An invitation, domain match or existing product session cannot waive strict SSO. Bind accounts by issuer and subject. Never merge directories by matching email.

### One product, three customers

- A self-service customer registers publicly and creates a personal workspace through the product's onboarding flow.
- A small business chooses invitation-only enrollment. A colleague with the same email domain still needs an invitation.
- An enterprise requires SAML and SCIM-only enrollment. An employee who signs in successfully before provisioning has no workspace access. After the directory mapping grants a role, the employee can enter with valid SSO evidence. Deactivation blocks access even if an old invitation is presented.

### Proposed controls and acceptance cases

- Treat exclusive policies as exclusive. Reject configuration that combines invitation-only or SCIM-only admission with an automatic bypass. Require explicit alternatives for mixed policies. Resolve the target policy again before activation and on workspace switches.
- Validate exact verified domains, reject ambiguous mappings and suspend automatic admission if verification lapses. A domain match is insufficient evidence of employment when the workspace requires directory provisioning.
- Audit policy changes, enrollment decisions and resulting grants. Preserve grant sources, prevent implicit owner promotion and reconcile uncertain writes. Retry without duplicating membership or restoring a removed grant.
- Run the same TS and Go fixtures for all four paths, changed policy during sign-up, strict SSO mismatch, cross-workspace attempts, replayed directory events and SIEM delivery. Provider setup and lifecycle follow [[design/enterprise-contract|the enterprise contract]].

## Native apps

The product can own the page opened in the [system browser authorization flow](https://www.rfc-editor.org/rfc/rfc8252.html). This preserves native PKCE and external sign-in boundaries.

```mermaid
sequenceDiagram
  participant App as Native app
  participant UI as Product sign-in page
  participant ID as Identity provider
  participant API as API with SDK
  App->>UI: Open system browser with state and PKCE
  UI->>ID: Complete required authentication
  ID-->>App: Redirect with authorization code
  App->>ID: Redeem with verifier
  ID-->>App: Access token and permitted refresh material
  App->>API: Send access token
  API->>ID: Verify identity and client evidence
  API->>API: Check workspace SSO and membership
```

## Phone-only OTP is deferred

For v0.6.0, use ZITADEL for every enabled sign-in method. Do not offer phone-only signup or rely on it for recovery. Never invent an email address to satisfy registration. Native apps still use the supported sign-in methods.

The [[review/contracts/provider-trial|local trial]] showed that an existing account with email on file and an enrolled phone could authenticate using an SMS code. This observation does not commit the release to SMS support. If enabled, verify delivery, expiry, retry limits, replay rejection and strict SSO enforcement before offering it.

## Product-owned invitations

**Decision for v0.6.0** The product owns invitation creation, storage, delivery, expiry, cancellation, acceptance and replay prevention. Heimdall blocks self-enrollment under invitation-only policy. The trusted product backend validates the invitation and invokes an authorized membership operation for the verified recipient. A browser-supplied invitation flag or role list is never sufficient.

The SDK checks current grant authority, workspace policy, role bounds and identity binding, then records the membership decision. The product correlates its invitation record with the membership operation using a stable idempotency key. If the outcome is uncertain, reconcile that operation before claiming success or attempting a replacement.

### Example · invite by phone

The following illustrates one product workflow. Products choose their own invitation format and states.

In a product-managed invitation flow, the product authorizes the inviter, records the intended workspace, immutable invite ID, expiry and proposed roles, and delivers the invitation. If provisioning is supported, create or resolve a provider identity first and store its issuer and subject. Treat the phone as mutable contact data. If there is no stable identity yet, require additional product approval of the verified account before activation.

| State | Transition | Result |
| --- | --- | --- |
| Pending | Number changes, invitation cancelled or expires | No membership, require a new invitation |
| Pending | Wrong issuer, subject or workspace | Reject without consuming the invitation |
| Pending | Verified matching account and valid invitation | Atomically claim the invite for this subject |
| Claimed | Recheck current grant authority and manifest bounds | Submit one managed membership command with a stable key |
| Claimed | Dispatch outcome unknown | Keep pending recovery, reconcile the same operation |
| Confirmed | Same subject retries | Return the prior result, never grant again after a later removal |

A recipient cannot self-assign proposed roles. Use an authorized grant workflow with narrowly scoped authority. Never distribute operator import credentials to devices. A product may instead require an owner to confirm the first sign-in. That avoids standing enrollment authority at the cost of an extra step. A recycled number must never silently attach an unrelated existing grant.

## Native integration recipe

**Operator** registers a public native client, exact redirect URIs, permitted scopes and API audience. Configure provider refresh rotation and idle and absolute limits. Thirty days is an example absolute device lifetime to test, never a guaranteed uninterrupted login.

**App** generates fresh state, nonce and a PKCE verifier. Send the S256 challenge through the system browser using a platform OIDC library. Verify the redirect, state and ID token as applicable. Redeem the code with the original verifier. Request offline access where permitted. Never embed a backend client secret.

**Device** stores refresh material in OS-protected storage. Serialize concurrent refresh attempts per session and replace rotated credentials atomically. On an ambiguous refresh, lost replacement or provider refusal, require sign-in again unless the provider documents safe recovery. Never reuse an earlier refresh token blindly. Delete local credentials on logout and request server revocation.

**Backend** receives the API access token. The mobile application never talks directly to OpenFGA. The same authorization code runs for a phone and a browser-backed API once identity is verified.

```typescript
const actor = await auth.tokens.verify(accessToken, { signal })
await auth.tenant(workspaceId).require(actor, "document.read", { signal })
```

```go
actor, err := auth.Tokens().Verify(ctx, accessToken)
if err != nil { return err }
return auth.Tenant(workspaceID).Require(ctx, actor, "document.read")
```

### Four independent clocks

Products configure session limits per verified client and can expose bounded runtime settings for enterprise workspaces. See [[review/identity/sessions|session policies and the workspace reauthentication example]].

| Clock | Proposed behavior |
| --- | --- |
| Browser cookie | Preserve eight hours absolute and thirty minutes idle by default |
| Native refresh family | Explicit provider and device policy, bounded by original absolute deadline |
| Identity freshness | Check authoritative revocation state on every protected operation and refresh, independently of token expiry |
| Workspace access | Fresh scoped authorization on each operation, independent of refresh |

**Dry run** On day ten the app refreshes successfully. An owner then removes membership. The next protected request is refused even though the device can still identify the user. A separate product-wide session revocation must also prevent the refresh family from restoring access.
