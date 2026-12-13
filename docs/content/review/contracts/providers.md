---
title: "Provider compatibility"
aliases:
  - design/explorations/v06/compatibility
---

[[review/index|Review]]  /  [[review/contracts/index|Section overview]]

**D1 · Provider decision** Retain ZITADEL as the baseline behind the SDK's provider boundary. Qualify each flow separately. A discovery field or provider feature list is insufficient to enable a profile. Require a maintained issuer for authentication, credentials and token issuance. Avoid a fork, custom OAuth server, custom OTP verifier or broad impersonation entitlement. Switching issuers only helps where the missing guarantee belongs to the issuer.

**Selected deployment** ZITADEL is the only identity platform Heimdall requires. Google and customer SAML/OIDC connections remain upstream of ZITADEL. Phone-only OTP is deferred. The [[review/contracts/provider-trial|local trials]] showed that deleting a provider session did not stop refresh and removing a machine key did not invalidate existing tokens. Both require independent enforcement before release.

## Evidence and scope

The [[evidence/v06-foundation|Phase 1 provider proof]] verifies the internal binding store with real ZITADEL assertions, authorization codes, token refresh and PostgreSQL. Both SDKs refused late refresh results and credentials retired during rotation. The [[evidence/v06-identity|Phase 2 proof]] covers the public human SDK paths. The [[evidence/v06-authority|Phase 3 agent proof]] covers isolated machine slots, live execution checks and a host-supplied workload binding. The machine access token alone supplies no independent proof of the caller's application or running task.

Reviewed December 12, 2026. Repository pins are ZITADEL API and Login 4.19.4, OpenFGA 1.22.0 and PostgreSQL 17.11. The existing Keycloak 26.8.2 fixture is an upstream enterprise test IdP only. Provider documentation can describe other versions. The public discovery response describes the configured verification issuer and does not attest its running image digest.

**Tested** means a specific exercise passed. **Advertised** means public discovery metadata. **Source** means a tagged implementation was found. **Gap** means we lack evidence sufficient to enable the relevant guarantee. Absence from discovery cannot establish that every version is incapable of a flow.

## Identity and token matrix

| Requirement | Evidence for the baseline | Decision and remaining work |
| --- | --- | --- |
| Human OIDC and [PKCE](https://www.rfc-editor.org/rfc/rfc7636) | Tested the web, native and CLI clients through Chromium with separate callback listeners and S256 | Retain backend-bound handles. Products still need to verify their [platform redirect](https://www.rfc-editor.org/rfc/rfc8252) and device keychain |
| SAML/OIDC federation and SCIM | All four SDK pairs exercised two independent directories with SAML and OIDC in each customer role | Strict SSO, isolated subjects, disablement, reactivation and removal passed the pinned CI jobs. Repeat during upgrade qualification |
| Service identities and [JWT bearer assertions](https://www.rfc-editor.org/rfc/rfc7523) | Advertised client credentials and JWT bearer grants. Tagged [machine JWT flow](https://github.com/zitadel/zitadel/blob/v4.19.4/internal/api/oidc/token_jwt_profile.go) and [client credentials](https://github.com/zitadel/zitadel/blob/v4.19.4/internal/api/oidc/token_client_credentials.go) | Both SDKs use independent machine accounts with one key per credential slot. The pinned tests verified audience, separate identity, rotation and disablement. Operator import remains a separate maintenance operation |
| Selective agent credential revocation | Required. Local test found no per-key attribution. Old tokens remained active after key deletion | The SDK denied A on first use after revocation and preserved B. The private issuer then rejected new assertions for the retired account. See [Sessions and members](review/identity/sessions) |
| Client authentication and [introspection](https://www.rfc-editor.org/rfc/rfc7662) | Advertised private_key_jwt. Tagged [introspection](https://github.com/zitadel/zitadel/blob/v4.19.4/internal/api/oidc/introspect.go) returns the token's client ID and actor | Two human clients sharing an audience retained distinct client IDs after refresh. The SDK verified the machine application through the host’s workload binding. The machine JWT path uses the machine username as client ID. Do not infer a separate application or instance from it |
| Client-wide session revocation | Required. Client attribution alone cannot distinguish a new login from an old session refresh | The live SDK tests refused old families across refresh and concurrent sign-in, preserved other clients and allowed a fresh login after a cutoff |
| Native refresh and [revocation](https://www.rfc-editor.org/rfc/rfc7009) | Advertised refresh, revocation, introspection and back-channel session logout | The verified backend family rejects old sessions after revoke-all. Issuer session deletion alone could still permit a refresh. Keep local cutoffs independent of provider cleanup |
| SMS sign-in | A pre-enrolled ZITADEL account with email on file completed the local code flow. Human creation without email failed | Phone-only OTP is deferred. No second issuer. Qualify any enabled SMS factor separately |
| [Token exchange, RFC 8693](https://www.rfc-editor.org/rfc/rfc8693) | [Tagged exchange handler](https://github.com/zitadel/zitadel/blob/v4.19.4/internal/api/oidc/token_exchange.go) exists. Exchange absent from observed discovery. [Provider guide](https://zitadel.com/docs/guides/integrate/token-exchange) requires configuration and actor impersonation authority | Conditional. No dependency for same-backend grants. For another API require audience-specific issuance, actor attribution and bounded privilege. Refuse exchange if ordinary agents would require broad impersonation |
| [Rich authorization requests, RFC 9396](https://www.rfc-editor.org/rfc/rfc9396) | No advertised authorization detail types or corresponding handler identified in inspected code | Gap for interoperable structured OAuth consent. Local resource constraints can use the graph. Do not advertise RAR compatibility |
| [DPoP, RFC 9449](https://www.rfc-editor.org/rfc/rfc9449) | No advertised algorithms or proof handler identified in the inspected paths | Gap for issuer-bound proof of possession. Require evidence of key binding at issuance and request validation, including method, target, time and replay protection |
| [OAuth mTLS, RFC 8705](https://www.rfc-editor.org/rfc/rfc8705) | No advertised certificate-bound access tokens or mTLS endpoint aliases. No certificate-bound token path established | Gap. A TLS proxy, private-key client authentication or an ordinary bearer JWT does not establish token-to-certificate binding |
| [SPIFFE Workload API](https://spiffe.io/docs/latest/spiffe-specs/spiffe_workload_api/) | Optional host verifier in both SDKs. Integrators supply the trusted workload evidence | Mutual TLS tests verified peer identity, key rotation, trust-domain refusal and explicit mapping. Live SPIRE infrastructure remains deployment-specific. A shared SPIFFE ID alone does not identify an individual replica |

Historical evidence is summarized in [[evidence/phase-2-acceptance|pinned service acceptance]] and [[evidence/managed-multiple-owners|operator verification]]. The tagged [discovery handler](https://github.com/zitadel/zitadel/blob/v4.19.4/internal/api/oidc/server.go) and [OIDC dependency](https://github.com/zitadel/oidc/tree/v3.47.5/pkg) were inspected alongside the [live verification issuer metadata](https://capability-zitadel-verification.up.railway.app/.well-known/openid-configuration). No live provider settings were changed.

## Authorization matrix

| Requirement | Evidence | Heimdall still needs |
| --- | --- | --- |
| Workspace roles, resource reads, isolation | Existing higher-consistency checks and typed resource reads | Machine principal types and actor-aware policy migration |
| Permission snapshots | Pinned [batch implementation](https://github.com/openfga/openfga/blob/v1.22.0/pkg/server/batch_check.go) with [default limit 50](https://github.com/openfga/openfga/blob/v1.22.0/pkg/server/config/config.go). Tested 40 correlated entries | Chunking, completeness and durable per-decision audit. No atomic snapshot promise |
| Time-bounded access | Tested a [conditional tuple](https://openfga.dev/blog/conditional-tuples-announcement) at the expiry boundary | Trusted clock, conditional writes, discovery parity, grant lifecycle and expiry audit |
| All four delegation directions | Relationship modeling is feasible in principle. No four-direction runtime proof | Delegability, recipient eligibility, execution binding, live ancestor checks, cycle prevention and cascading revocation |
| Instructed execution | A token can identify a caller. It cannot establish product-specific request authority | Check initiator's permission to request the action and executor's independent permission to perform it |
| Product-defined usage limits | An authorization check cannot establish that a use occurred | Products supply trusted attributes and own consumption, concurrency and retries |

### Reproduce the graph observation

Use the exact OpenFGA image digest in deploy/verification/versions.json with disposable memory storage. Define an agent type and a document reader relation accepting an agent with a condition comparing two timestamps, now strictly earlier than deadline. Set the deadline on the tuple to 2026-12-12T10:00:00Z. Supply now from the trusted caller. Use BatchCheck with HIGHER_CONSISTENCY and distinct correlation IDs.

| Input | Observed in this review |
| --- | --- |
| One second before deadline | Allowed |
| At deadline and one second after | Denied in both cases |
| Missing now | Per-item validation error. SDK must propagate incomplete evaluation |
| Forty entries for the same tuple before deadline | Forty allows. This tests request shape, not forty distinct permissions or throughput |
| Delete the tuple and repeat the earlier pre-expiry check | Denied |

This probe used synthetic times and a disposable container. It did not exercise PostgreSQL concurrency, SDK enforcement or end-to-end agent authentication.

## Security requirements independent of provider

- Reject a deployment requesting a guarantee it cannot verify. Never fall back silently from sender-bound credentials to bearer-only access or from delegated to independent execution.
- Authenticate a logical machine separately from the calling application and running instance. Service account credentials can establish the first. Instance attribution requires distinct, verified evidence. Where required, bind the credential, principal, client and permitted execution together and enforce the binding at every ingress.
- SPIFFE is optional. For sensitive isolated tasks require a proven alternative or refuse activation. Verify the specific workload assignment and revocation behavior. Workload identity by itself does not isolate two tasks running in a single process.
- Keep authentication, signing, key rotation and credential recovery with maintained providers and libraries. Keep authorization relationships in OpenFGA. Keep scope validation, grant lifecycle and durable decisions in the SDK. No general-purpose token minting or companion exchange service.

## Provider selection

The [[review/contracts/alternatives|historical comparison]] evaluated a broader enrollment requirement. No issuer migration is planned. Preserve separate identity, product and environment boundaries even when products share one installation.

## Qualification rule

The first validation work runs the same positive and negative cases against the pinned issuer. A required capability without passing evidence blocks release. Record the image digest, client configuration, verified claims, failure behavior and sanitized results in both language consumers.

| Capability | Pass condition | If the pin falls short |
| --- | --- | --- |
| Product-owned sign-in | Verify the subject and client on a clean device. Reject replay, unsupported methods and strict SSO bypass | Keep unsupported methods disabled. Do not synthesize identity data |
| Client and machine attribution | Distinguish two clients with the same audience and two credentials of one logical agent, including after refresh | Use separately authenticated workload bindings or distinct provider identities mapped to the agent. Reject ambiguous evidence |
| Immediate revocation | Old session family refused after refresh and unrelated family survives | Require a backend-bound session or disable the incompatible profile. No legacy exception |
| Existing enterprise baseline | Preserve tenant SAML and OIDC evidence, SCIM deactivation, issuer isolation and audit delivery | Block any release that regresses these guarantees |

A missing optional protocol such as RAR or token exchange alone is not a migration trigger. If supported configuration, upstream upgrades and isolated credential bindings still fail required cases, stop qualification and evaluate maintained alternatives against the same release criteria. Replacing an issuer requires a separate approved migration because it changes account identity. No provider switch has been made.

## Validation order

1. Prove two machine identities, two clients sharing an audience and isolated executions on the pinned baseline. Record which claims or authenticated channels establish each identity. Fail mixed or missing evidence.
2. Test two simultaneous tasks for one agent. Require denial of cross-task use, independent-credential fallback, stale permissions and revoked ancestors. Compare TS and Go audit events.
3. Test native sign-in, browser and CLI sessions against the same revocation barriers. Confirm stale refresh cannot restore access.
4. Recheck strict tenant federation, SCIM deactivation and audit delivery across both products.

**Resolved boundary** Third-party APIs use their own authentication and authorization. Heimdall guards the product’s outbound operation using an application-owned connection reference. Credential management stays with the product or its integration platform. External token exchange and RAR are therefore optional interoperability capabilities for this use case. Sender proof and execution isolation on the incoming request remain independent requirements.
