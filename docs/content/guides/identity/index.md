---
title: Sign-in
---

You own the screens. The SDK runs on your backend, talks to ZITADEL and returns the next step to show. A successful sign-in identifies a person. Check their workspace permission separately before reading or changing data.

## Choose a client

- [Browser sign-in](identity/browser) uses a confidential web client, a callback and a protected session cookie.
- [Native apps and CLIs](identity/devices) use separate public clients, a system browser and PKCE.
- [OAuth and PKCE](identity/oauth) protects APIs that receive an OAuth access token, including hosted MCP endpoints.
- [AI agents](agents/index) use a verified workload and a machine credential.

Configure each client in your [SDK setup](sdk/index). Browser, native and CLI clients can have different session lifetimes and permission limits.

```mermaid
sequenceDiagram
  participant User
  participant App as Your app
  participant SDK as Heimdall
  participant IdP as ZITADEL
  User->>App: Open sign-in
  App->>SDK: Begin for the selected client
  SDK-->>App: Next step and reference
  App-->>User: Render the step
  User->>App: Submit or return from SSO
  App->>SDK: Advance the same attempt
  SDK->>IdP: Verify and exchange the code
  SDK-->>App: Session handle
  App->>SDK: Authenticate and check workspace access
  SDK-->>App: Allow or deny
```

## Choose who can join

[Enrollment](identity/enrollment) supports public registration, invitations, verified domains and SCIM. You can require [SAML or OIDC](identity/sso) for one workspace and keep password login for another. [SCIM](identity/scim) keeps access aligned with the customer directory.

The human sign-in API supports passwords, email verification and recovery, and configured enterprise SSO. Version 0.6.1 does not expose SMS, phone-only enrollment, passkeys or generic social sign-in buttons.

## Keep access current

[Manage sessions](identity/sessions) to refresh a credential or revoke a session, a subject’s sessions or a whole client. [Remove a workspace membership](access/workspaces) to end access to that workspace only.
