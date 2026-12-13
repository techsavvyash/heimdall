---
title: Enrollment
---

Decide who can join each workspace. You can offer public signup in a personal workspace and require a company invitation or directory account elsewhere.

## Choose a policy

Resolve `identity.policy` in TypeScript or `IdentityOptions.Policy` in Go for the SDK-supplied product, environment, client, intent and workspace. Read trusted product settings, maintain explicit policy revisions and grant editing authority through a product-specific permission. Set the allowed methods, enrollment type and role bounds independently for each workspace.

| Policy | Product input | SDK enforcement |
| --- | --- | --- |
| `public` | Set `allowRegistration` or `allowRecovery` in policy. Configure `registration` with the ZITADEL organization and verification URL, and `recovery` with the organization and reset URL. Enable the corresponding provider settings and configure email delivery. | Registration requires verified email before login. Public enrollment issues a product session without granting a workspace role. Recovery changes the password and requires a separate sign-in. |
| `invitation-only` | Supply an opaque `invitationRef` on `enroll`. Implement `verifyInvitation` against your invitation store. Bind the invite to the verified issuer and subject, workspace, expiry and approved roles. | Compares trusted recipient and workspace evidence and enforces current role bounds. An invitation never waives strict SSO. |
| `verified-domain` | Provide exact domain rules with proof expiry, a rule ID and a starting role. Verify the organization controls the domain and maintain that proof. | Requires a provider-verified email for a current domain rule scoped to the requested workspace. |
| `scim-only` | Map the directory organization and approved rule to a workspace. Supply `readDirectory` with authoritative state and SCIM external ID for the verified subject. Use an approved activation ID for enrollment. | Rechecks active directory state and activation evidence for admission. Protected operations recheck active directory state and current tenant policy. |

## Sign up or reset a password

For public signup, begin with intent `enroll` and method `register`. The registration turn accepts email, given name, family name and password. The `verify_email` turn accepts the issuer's code and the password, then continues to the callback. For password recovery, begin with intent `recover` and method `password`, including for a device. Submit the identifier, then the reset code and new password. A `recovered` result completes the reset. Start sign-in separately.

Configure verification and reset links for your product and arrange email delivery in ZITADEL. Return to the [browser flow](identity/browser) to finish the attempt.

## Accept an invitation or directory assignment

For invitation, domain and SCIM enrollment, implement `claimEnrollment` or `ClaimEnrollment`. Atomically claim the approved source in your product journal and return the authorized sponsor's issuer and subject. Retain one stable enrollment operation key and its outcome. Heimdall checks the sponsor's current grant authority, records the durable managed operation and enforces the approved starting roles. If a write has an uncertain outcome, reconcile the existing operation before retrying. Retain enough history to prevent a replay from restoring a removed grant.

Your application creates invitations, sends them and decides when they expire. A pending invite for one workspace cannot be used as proof for another. Check [enterprise SSO](identity/sso) and [SCIM status](identity/scim) for the workspace being joined.
