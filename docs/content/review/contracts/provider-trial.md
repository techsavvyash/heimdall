---
title: Provider feasibility results
---

[[review/contracts/providers|Compatibility matrix]] · December 12, 2026 · D1, D2 and D3

**Decision for v0.6.0.** Use ZITADEL 4.19.4 as the sole identity platform. Phone-only OTP is deferred. The phone trials remain historical evidence. The required follow-up is to prove immediate revocation with backend-bound sessions and independently identifiable agent credentials.

## What ran

A disposable local ZITADEL API from the repository pin used PostgreSQL 17.11. The API image digest was sha256:90a3045b80a2b5b395e1e770302076906af3a5911225af7c464b4f3bd00d0a1b. The test used the headless session API and a separate login client. A second isolated trial ran the [Supabase Auth v2.197.0 release](https://github.com/supabase/auth/releases/tag/v2.197.0) on local PostgreSQL. The Darwin arm64 archive matched the published SHA-256 digest 3fb7998e7061e2c14f3f9555b1d94d447358c965395728e0d81eac82e0e5868b.

Both trials used synthetic accounts, loopback HTTP and controlled codes. No SMS was sent. These are provider observations from disposable probes. They do not certify a production transport, an installed SDK, a phone device, a managed offering or an enterprise migration.

| Case | Observation | Consequence |
| --- | --- | --- |
| Deferred · Empty account | POST /v2/users/new with a profile, username and verified phone but no email or password returned HTTP 400 requiring Human.Email. Both creation messages in the [pinned user API](https://github.com/zitadel/zitadel/blob/v4.19.4/proto/zitadel/user/v2/user_service.proto) require email | Block this enrollment path. Never generate placeholder email addresses or assert fabricated verification |
| Optional · Existing account | With an email and verified phone on file, no password, and SMS enrolled, a fresh session accepted user lookup plus an SMS code. The wrong code and a replay failed. Both clients received tokens | SMS as the only sign-in factor worked under these conditions. This test preverified the phone and used the test-only return-code option |
| I8, A7 · Shared audience | A confidential web client and a public native registration in one project used S256. Both code replays failed. Introspection identified the correct subject, project audience and distinct client before and after refresh. Refresh rotated, and replay of the old refresh failed | The tested user flows support client attribution. The native exchange ran through an HTTP driver. Device redirects and secure storage remain separate tests |
| I5, I6 · Logout | In a separate run without prior refresh replay, deleting the shared provider session made both refreshed access tokens inactive. Both latest refresh tokens then produced new access tokens that introspected active. No session ID appeared in the tested introspection results | A provider session deletion alone fails the required cutoff. Use a backend session and reject unbound products of refresh |
| A4, A7 · Agent keys | Issued three tokens using [signed service-account assertions](https://zitadel.com/docs/guides/integrate/service-accounts/private-key-jwt), two keys on account X and one on Y. Each intended project introspection succeeded. A different project reported inactive. Neither access payload nor introspection identified the assertion key | The key signing a client assertion cannot be recovered from these issued tokens. A token ID identifies a token, without proving which credential minted it |
| A4 · Selective cutoff | Deleting X’s first key stopped new issuance with that key. All three existing tokens still introspected active. Disabling X made both X tokens inactive and left Y active | Map independently revocable credentials to distinct provider subjects or require a separate verified credential binding. Prove the mapping at every entry point |
| Historical · Alternate issuer | A local [Supabase phone flow](https://supabase.com/docs/guides/auth/phone-login) with a [loopback SMS hook](https://supabase.com/docs/guides/auth/auth-hooks/send-sms-hook) created a user with no email or supplied password. Two fresh SMS flows and a refresh returned the same verified subject. Wrong, replayed and expired codes returned HTTP 403 | Phone-only identity is feasible with a maintained provider. This trial did not prove a ZITADEL federation bridge, client binding, enterprise access or D3 for this provider |

## The boundary to implement and retest

The [[evidence/v06-foundation|live binding tests]] now exercise the storage and issuer interaction in both SDKs. Their results cover the first part of the boundary below.

```mermaid
flowchart TD
  Login[Verified fresh login] --> Bind[Bind issuer subject client and local family]
  Bind --> Check{Current local authority?}
  Refresh[Refresh inside the original family] --> Check
  Check -->|No or unavailable| Stop[Refuse before work]
  Check -->|Yes| Policy[Evaluate current tenant and operation]
  Policy --> Audit[Commit decision receipt]
  Revoke[Revoke locally and commit] --> Check
  Revoke --> Cleanup[Retry provider cleanup independently]
```

**Humans.** Only a verified new login transaction can create a local family. Keep refresh under backend control. Bind the product, environment, authenticated client, issuer, subject and family at creation. Check current revocation state on every use and recheck before saving refresh results. Force a race by holding the provider response until after a revocation commit. Discard the response. A raw provider bearer cannot bootstrap a new family or bypass this check through another endpoint.

**Agents.** Start with one independently revocable provider identity per credential slot. Map each verified issuer and subject to exactly one current slot in the product and environment. Map slots to the same logical agent so grants stay with the agent. Prohibit multiple independent keys on a slot. Rotate by provisioning a new slot and atomically retiring the old binding. Revoke the slot locally before upstream cleanup. Authenticate the calling application and execution separately when required. A machine subject alone cannot prove the running instance or task. Test restricted and independent tasks concurrently, including a swapped credential.

**Phone identity.** Do not provision a second issuer or invent an email address. A phone number alone cannot establish identity or membership. Keep customer federation through ZITADEL.

## Reproduce the decisive cases

1. Start fresh pinned services using the verification bootstrap settings with local-only endpoints and an ephemeral database. Use separate administrator and login credentials. Create an isolated organization and project. Register two authorization-code clients with refresh enabled. Request the same project audience.
2. Run the two enrollment variants above. For the second, enroll the SMS factor and request a session challenge. Verify the provider rejects a wrong code, accepts the correct one and rejects reuse. Never enable code return for an untrusted client.
3. Complete separate authorization requests against the same session. Use independent state and S256 verifiers. Check each code only once, then exercise reuse. Inspect both access tokens. Run refresh replay and session deletion in separate trials to avoid confounding the result. After deletion inspect old and newly refreshed tokens separately.
4. Use two machine accounts and three independent keys. Test intended and unrelated project introspection, remove one key, test old access and new issuance separately, then disable the account. Record only pass flags and field names.
5. In the alternate trial enable phone login and route delivery to an in-memory receiver. Request a code with account creation enabled, verify it and fetch the authenticated user. Repeat from an empty client. Verify stable ID, absent email, confirmed phone and successful refresh. With a 12-second challenge lifetime, wait 14 seconds before attempting the expiry case.

## What can still block implementation

The provider choice is closed. The [[review/contracts/alternatives|historical comparison]] explains the earlier phone-only requirement. The existing [[evidence/phase-2-acceptance|enterprise evidence]] covers earlier SAML, OIDC and SCIM tests. This trial did not repeat them. Run them again across both product boundaries, including a local sign-in attempting to enter a strict SSO workspace. Retain the [[review/delivery/validation|full validation gate]] for revocation races, isolated task credentials, both SDKs and operational failures.
