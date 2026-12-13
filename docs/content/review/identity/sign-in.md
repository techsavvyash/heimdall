---
title: "Sign-in and enrollment"
aliases:
  - design/explorations/v06/identity
---

[[review/index|Review]]  /  [[review/identity/index|Section overview]]

## Product-owned screens by default

Every product controls its first-party sign-in, signup, recovery and enrollment screens. The candidate SDK exposes the next permitted step as data. ZITADEL verifies factors. Heimdall enforces policy, binds the transaction and verifies the resulting identity. The [[guides/v06-identity#attach-the-browser-to-your-product|identity integration guide]] shows how to mount these routes.

### One step at a time

| Product renders | Heimdall and the provider enforce |
| --- | --- |
| Sign-in options | Offer only configured and supported methods allowed for this workspace |
| Identifier, password or verification code form | Bind the challenge to the current flow and forward evidence through a supported provider API |
| Company SSO | Use the SDK-managed ZITADEL intent and callback. The organization's SAML or OIDC provider controls its own credential and consent screens |
| Registration and recovery | Enforce required verification, prevent account disclosure and keep workspace grants separate |
| Success or retry | Complete only after identity, client and applicable SSO checks. Refuse expired, replayed or skipped steps |

**Dry run** A product offers email and company sign-in. North requires corporate SSO. For North, the SDK returns the configured company redirect and refuses direct password submission. After the provider callback the product renders its own welcome page. The first protected request still requires workspace access.

The product backend uses the TS or Go SDK. The browser receives a short-lived opaque flow reference and safe rendering data. The SDK binds each transition to the initiating browser, application, workspace intent and expected challenge. Keep provider session secrets and privileged login credentials server-side. Protect submissions against CSRF, replay and automated attempts. Exclude credentials and codes from logs and analytics. Render a refusal when the configured factor is unavailable.

The product backend uses ZITADEL’s Login API to attach a verified session to the authorization request. The local browser probe exercises the complete callback through product-owned routes. [ZITADEL custom OIDC login](https://zitadel.com/docs/guides/integrate/login-ui/oidc-standard)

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

### Controls and acceptance cases

- Treat exclusive policies as exclusive. Reject configuration that combines invitation-only or SCIM-only admission with an automatic bypass. Require explicit alternatives for mixed policies. Resolve the target policy again before activation and on workspace switches.
- Validate exact verified domains, reject ambiguous mappings and suspend automatic admission if verification lapses. A domain match is insufficient evidence of employment when the workspace requires directory provisioning.
- Audit policy changes, enrollment decisions and resulting grants. Preserve grant sources, prevent implicit owner promotion and reconcile uncertain writes. Retry without duplicating membership or restoring a removed grant.
- Run the same TS and Go fixtures for all four paths, changed policy during sign-up, strict SSO mismatch, cross-workspace attempts, replayed directory events and SIEM delivery. Provider setup and lifecycle follow [[design/enterprise-contract|the enterprise contract]].

## Native apps and CLIs

The candidate uses the system browser with separate registered public native and CLI clients. The device keeps a fresh S256 PKCE verifier and starts the product flow with its challenge. Heimdall performs the issuer authorization and token exchange through the backend. The device receives an opaque session handle and stores it in protected storage. The local proof uses separate loopback callback listeners. [[guides/v06-identity#sign-in-from-native-apps-and-clis|Native and CLI integration]]

## Enabled methods

The candidate supports password sign-in, verified email registration and recovery, and organization-scoped SAML or OIDC. SMS sign-in, phone-only enrollment and recovery, passkeys and generic social sign-in buttons are deferred. A historical [[review/contracts/provider-trial|local trial]] showed an email-backed account with an enrolled phone could authenticate by SMS. The current browser proof exercises refusal of disabled SMS and phone-only enrollment.

## Product-owned invitations

**Decision for v0.6.0** The product owns invitation creation, storage, delivery, expiry, cancellation, acceptance and replay prevention. Heimdall blocks self-enrollment under invitation-only policy. The trusted product backend validates and claims the invitation for the verified recipient. Heimdall checks the current authority of the sponsor returned by the product and invokes the managed membership operation.

The SDK checks current grant authority, workspace policy, role bounds and identity binding, then records the membership decision. The product correlates its invitation record with the membership operation using a stable idempotency key. If the outcome is uncertain, reconcile that operation before claiming success or attempting a replacement.

### Example · invitation delivery by phone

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

## Session clocks

The client sets absolute and idle limits on new product sessions. Browser defaults are eight hours absolute and thirty minutes idle. Native and CLI registrations supply their own limits. Refresh is bounded by the original absolute deadline and the current provider session. It preserves authentication age and leaves activity clocks unchanged.

On each protected request, the backend authenticates the opaque credential and asks Heimdall to evaluate the workspace's current policy and membership. A longer session lifetime cannot waive a workspace reauthentication deadline or a committed revocation. [[review/identity/sessions|Session policies and revocation]]
