---
title: Enterprise SSO
---

Require SAML or OIDC for a specific workspace. For example, Acme can require its corporate identity provider while another customer uses password sign-in. Map each workspace to the correct ZITADEL organization. Use separate organizations when customers administer their own providers independently.

## Set up a provider

1. Authorize a product administrator to manage identity for the mapped ZITADEL organization. Use `prepareEnterpriseProvider` from `@techsavvyash/heimdall-sdk/provisioning` or Go `provisioning.PrepareEnterpriseProvider` to prepare a candidate. Supply SAML metadata XML or the upstream HTTPS OIDC issuer and client credentials. The helper returns SAML metadata or an OIDC callback for the enterprise IdP administrator. Keep a durable dispatch claim. If creation is uncertain, recover a verified provider ID before continuing.
2. Configure the product's `federationCallbackUri` or `FederationCallbackURI` for the upstream intent return. Keep this route separate from the registered application code callback. On the first return advance with `step: "federation"`. Follow the SDK's next redirect and complete the application's `callback` step.
3. Test the candidate in a scoped verification workspace. Use `verifyEnterpriseProviderTest` or `VerifyEnterpriseProviderTest` with a principal freshly authenticated there, then publish the tested configuration through your authorized settings workflow. Keep setup credentials out of login requests and clients.
4. Resolve the published workspace policy with the required method `sso`, organization ID, provider ID, protocol `saml` or `oidc`, policy version and maximum authentication age in milliseconds. If using a separate `tenantSSOPolicy` source, keep it in agreement with the identity policy. Start a new target-workspace login whenever the available evidence fails that workspace's current policy.

## Switch workspaces

The product binds accounts by issuer and subject. Independent directories keep separate accounts. After a workspace switch, establish the target account's session when required and evaluate that subject's own memberships. Use the verified target issuer, subject, client and workspace evidence at every check.

For example, a personal password session cannot open Acme when Acme requires a recent SAML sign-in. Send the user through Acme’s provider, then check the resulting account’s membership. Never merge two directory accounts by email address.

[Choose an enrollment policy](identity/enrollment) · [Sync directory access](identity/scim) · [Configure session age](identity/sessions)
