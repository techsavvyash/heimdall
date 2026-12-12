---
title: "Historical comparison · Phone-only enrollment"
---

[[review/contracts/provider-trial|Local baseline]] · [[review/contracts/providers|Compatibility matrix]] · Exploration, December 12, 2026

**Superseded exploration.** This comparison assumed phone-only registration was mandatory. The [[review/scope|current decision]] keeps ZITADEL and defers that requirement. The candidate tests below are relevant only if the requirement returns.

## What one provider means

One identity platform serves multiple products. It may have separate projects, tenants, signing keys and issuer URLs. Customers can still bring their own enterprise directories. A transport delivers SMS messages. Neither requires us to operate a second identity system for phone users.

```mermaid
flowchart TB
  Web[Product owned screens] --> App[Product API with Heimdall]
  Native[Native or CLI] --> App
  Agent[Agent instance] --> App
  App -->|Verify identity and client| IdP[One identity platform]
  IdP --> SMS[SMS delivery]
  IdP --> North[North enterprise SAML]
  IdP --> South[South enterprise OIDC]
  Directory[Customer provisioning] -->|SCIM| IdP
  App -->|Membership and permissions| Graph[OpenFGA]
  App -->|Sessions and revocation| DB[(Product PostgreSQL)]
  App -->|Durable receipts| Audit[(Audit outbox)]
  Audit --> SIEM[Product export job]
```

The provider owns credential verification, recovery, federation and identity lifecycle. Heimdall binds those results to a client, session, credential and task. OpenFGA stays authoritative for membership and grants. A provider-issued role or a SCIM group never bypasses that graph. SIEM must include the product's actual decisions, including refusals. Identity provider logs alone cannot supply them.

## Two candidates to qualify

The links identify documented capabilities. The last column describes the proof still needed for **both**. A mobile OTP API and a separate OIDC endpoint can each work while the combined journey fails.

| Requirement | FusionAuth | Descope | Decisive test |
| --- | --- | --- | --- |
| Phone as the only account identifier and factor | [Sole phone identifier](https://fusionauth.io/blog/announcing-fusionauth-1-59), [optional password](https://fusionauth.io/docs/apis/users/create), [OTP API](https://fusionauth.io/docs/authentication/one-time-passwords/configure) | [Backend SMS signup and verification](https://docs.descope.com/auth-methods/otp/with-sdks/backend) | Create from an empty directory with no password or email. Verify the number before granting access. Sign in again from another device |
| Product-designed screens | [Login and registration APIs](https://fusionauth.io/docs/users/register/register-user-login-api), [WebAuthn](https://fusionauth.io/docs/apis/webauthn/) | [Passwords](https://docs.descope.com/auth-methods/passwords/with-sdks/backend), [passkeys](https://docs.descope.com/auth-methods/passkeys/with-sdks/backend) | Exercise signup, email login, Google callback, passkeys and recovery. Keep factor verification with the provider. No compulsory hosted first-party form |
| Native and CLI | [Authorization code with PKCE](https://fusionauth.io/docs/authentication/oauth/authorization-code) | [OIDC endpoints and PKCE](https://docs.descope.com/identity-federation/applications/oidc-apps/oidc-endpoints) | Finish the custom sign-in transaction through the original public client's S256 challenge. Check client attribution after refresh, wrong redirect and replay |
| Enterprise SSO | [SAML and OIDC](https://fusionauth.io/docs/authentication/identity-providers/), [explicit linking controls](https://fusionauth.io/docs/authentication/identity-providers/linking-strategies) | [Per-tenant federation](https://docs.descope.com/management/tenant-management/sso), [configuration API](https://docs.descope.com/api/management/tenants/sso) | Set up two independent directories through an authorized backend. Demand verified organization, connection, protocol and authentication time on every switch |
| Inbound SCIM | [Tenant-level provisioning, Enterprise required](https://fusionauth.io/docs/users/provision/scim/) | [SCIM provisioning](https://docs.descope.com/management/tenant-management/scim), [plan constraints](https://www.descope.com/pricing) | Create, update, disable, replay and delete. Access must disappear only in the affected scope. Test SCIM-only enrollment against unsolicited SSO signup |
| Machine identities | [Entity client credentials](https://fusionauth.io/docs/authentication/oauth/client-credentials) | [Machine access keys](https://docs.descope.com/management/m2m-access-keys) | Give one logical agent two independently identifiable credentials. Revoke A, test already issued tokens and new issuance, keep B usable. Swap clients and tasks |
| Deployment | [Self-hosted installation](https://fusionauth.io/docs/deploy/) | [Hosted and private cloud](https://docs.descope.com/how-to-deploy-to-production/private-cloud) | Check licensing, reproducible test projects, upgrade, backup, restore, audit access and project isolation. A managed dependency changes what Compose and Helm can reproduce locally |

### Where deployment choices matter

**FusionAuth**. Map an independently administered directory to its own provider tenant, with separate application registrations for products and clients. Prove that the backend can select the correct tenant before starting authentication without trusting an unverified tenant hint. Test how many tenant and application registrations one customer needs. Use explicit identity links. Inspect whether the passwordless API exposes a usable code to backend code and keep any such response away from browsers and logs. Confirm the commercial plan covers development, CI and customer-operated deployments. The community edition cannot prove the mandatory SCIM path.

**Descope**. Start with one project per product and environment, then map each enterprise customer to a tenant. Review [SSO conversion and auto-association](https://docs.descope.com/auth-methods/sso/settings) before provisioning. Test the same email across two unrelated directories in both creation orders, including SCIM before SSO. Reject any configuration that merges accounts by email or allows one customer to take over an existing account. Confirm project limits and whether a clean test environment can be provisioned automatically. A hosted dependency would require external configuration in Compose and Helm.

## Why the other options rank lower

| Platform | Evidence and remaining concern |
| --- | --- |
| ZITADEL | The [local trial](review/contracts/provider-trial) rejected enrollment without email. The [v4.22.0 human creation schema](https://github.com/zitadel/zitadel/blob/v4.22.0/proto/zitadel/user/v2/user_service.proto) still marks email required on CreateUser. An upgrade alone has no demonstrated fix |
| Keycloak | [26.8 promotes SCIM to supported](https://www.keycloak.org/docs/26.8.2/upgrading/). I found no verified built-in route for the combined phone-only signup and fully custom login journey. Maintaining an [authenticator extension](https://www.keycloak.org/docs/26.8.1/server_development/) would add security maintenance |
| authentik | [SMS enrollment](https://docs.goauthentik.io/add-secure-apps/flows-stages/stages/authenticator_sms/) and [machine authentication](https://docs.goauthentik.io/add-secure-apps/providers/oauth2/machine_to_machine/) are promising. Its [headless executor](https://docs.goauthentik.io/add-secure-apps/flows-stages/flow/executors/headless/) lists limited stages. [Inbound SCIM DELETE](https://docs.goauthentik.io/users-sources/sources/protocols/scim/) removes the underlying user, making isolation critical |
| Auth0 | [SMS login](https://support.auth0.com/center/s/article/Support-for-Non-Email-Based-Login-in) and [enterprise SCIM](https://support.auth0.com/center/s/article/SCIM-support-at-Auth0) warrant consideration. [Embedded login limitations](https://support.auth0.com/center/s/article/Embedded-login-with-Passwordless-connection-not-working) make the supported backend and organization flow a prerequisite for a trial |
| Supabase Auth | Phone-only passed locally and [project SAML](https://supabase.com/docs/guides/auth/enterprise-sso/auth-sso-saml) is documented. I have no equivalent proof for the complete tenant-specific enterprise provisioning and machine identity requirements |

## Stop early on the expensive gaps

1. **Before purchasing or migrating**, obtain an evaluation environment with inbound SCIM, machine access and at least two independent enterprise connections. Check whether every Heimdall adopter would need a commercial agreement. Confirm whether the environment can run in CI.
2. **First transaction**. Create an account by phone alone on a product-owned screen. Establish the intended web and native sessions, rotate refresh and revoke on another replica. Confirm that the first post-commit request fails and refresh cannot reestablish access. Reject a raw provider token at any ingress requiring a bound session.
3. **First enterprise customer**. In two products with overlapping workspace IDs, try to enter a strict workspace using the phone session. Require SSO, verify the actual connection, then disable the user via SCIM. Confirm no stale admission, unrelated customer impact or account merge.
4. **First agent**. Authenticate two credentials for one logical agent. Require evidence of independent credential slots and any required instance binding. Execute two tasks with different rights, then revoke one. Check the other survives and verify decision receipts in the SIEM sink.
5. **Before a switch**, run the [full acceptance matrix](review/delivery/scenarios), including TS and Go, all four delegation directions, enrollment modes, audit, failure recovery and packaging. Rehearse an offline cutover with explicit issuer and subject mapping, graph reconciliation, invalidation of old sessions and a tested rollback. Never accept both issuers indiscriminately or transfer grants by matching profile fields.

**Decision rule**. Choose one proven platform for the deployment. If none qualifies, keep the release blocked and identify the specific failed requirement. Do not silently add another issuer, ship a custom OTP verifier or weaken immediate revocation.
