# Public identity qualification

Start with Node 24, pnpm 12.10.1, Go 1.24 or newer, Docker, OpenSSL and the frozen workspace install.

```sh
pnpm run test:sessions
pnpm run test:identity
pnpm exec playwright install --only-shell chromium
pnpm run test:identity:browser
```

Run the [customer federation fixture](enterprise/README.md) separately. It requires Java 21 to represent two independent enterprise directories during testing. The deployed product uses ZITADEL as its issuer.

## What each proof observes

| Proof                                         | Cases          | Independent observations                                                                                                                                                                                       |
| --------------------------------------------- | -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Browser](browser/README.md)                  | I1, I7, I8     | Real screens, callbacks, isolated device handles, enrollment, recovery, refresh races and refusal of unsupported factors                                                                                       |
| [Enrollment and member pages](admissions.mjs) | I2, P5         | Invitation scope and recipient, policy changes during admission, exact verified domains, public login without grants, retry counts, direct tuples, cursor binding and fresh authorization on every page        |
| [Enterprise](enterprise/README.md)            | I2, I3, I5, I6 | SCIM-only admission, same email across two subjects, strict SAML/OIDC, replay of an earlier activation and continued access in an independent workspace                                                        |
| [Product timeout changes](timeout.mjs)        | I4             | Product-owned compare-and-set, authorized admin, out-of-range and stale changes, immutable deadlines on refresh, tighter policy on three clients and continued access in the other workspace                   |
| [Revocation](cutoffs.mjs)                     | I5, I6, I8     | Cross-process first use after commit, rejected late callback, sibling and fresh login survival, client and subject isolation, rollback on receipt failure and refusal when the revocation store is unavailable |
| [Provider behavior](issuer-revoke.mjs)        | I5, I6, I8     | Exact token, retired predecessor, dropped refresh replies, independent siblings and removal of the original identity-provider session                                                                          |
| [Session persistence](../sessions/README.md)  | I4, I5, I6, I8 | Encrypted state, deterministic provider failures, contested refresh, revocation and deactivation races                                                                                                         |

The directory run adds a logical agent through the managed membership API alongside the three humans. The fixture identifies its stable reference in the product registry. Both SDKs must return the same four principals on plain and enriched pages. Only the human entries can have display names. Removing the reader prevents both continuations even when the profile service is unavailable. This proves directory classification. Agent sign-in has its own qualification.

Each public pair runs in separate processes. The first TypeScript process uses the Promise entry point and the second position uses Effect when it runs TypeScript. The Go worker calls the public package. A product reauthenticates the handle for each request. A principal lasts only for a bounded request. The held-principal test deliberately retries after a committed cutoff.

The lab starts from the v0.5 database layout, stages the new schema and verifies refusal of the wrong reader protocol on either side of activation. It uses a dedicated runtime database role. The administrator observes the graph, stored decisions, SIEM delivery rows and revocation receipts separately. The lab can cut access to its own disposable databases and graph. It never takes credentials for a product or a shared service.

The private Railway worker runs the public pair matrix through the same script in process mode. It emits only language pairs, client profiles and a count of completed SDK calls. A test failure does not report credentials or raw provider errors. The count is a completeness check. The browser and customer-directory jobs have separate results. These probes contribute evidence to [release qualification](../acceptance/README.md).
