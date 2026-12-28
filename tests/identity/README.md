# Public identity qualification

Start with Node 24, pnpm 12.10.1, Go 1.24 or newer, Docker, OpenSSL and the frozen workspace install.

```sh
pnpm run test:sessions
pnpm run test:identity
# To run only the OAuth portion of the identity suite
pnpm run test:oauth
pnpm run test:authority:storage
pnpm run test:authority
pnpm exec playwright install --only-shell chromium
pnpm run test:identity:browser
```

Run the [customer federation fixture](enterprise/README.md) separately. It requires Java 21 to represent two independent enterprise directories during testing. The deployed product uses ZITADEL as its issuer.

## What each proof observes

| Proof                                          | Cases              | Independent observations                                                                                                                                                                                       |
| ---------------------------------------------- | ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Agent credentials](authority-credentials.mjs) | A2, A4, A7         | Zero access at registration, independent client ceilings, two task credentials, role and resource checks, isolated machine keys, verified TLS peers and selective cutoffs                                      |
| [Delegation](authority-delegations.mjs)        | A1, A2, A3, A5, A6 | Four grant directions, denied task expansion, expiry, stale revisions, mandatory limits, revoked ancestors and queued instruction revalidation                                                                 |
| [Authority storage](authority-storage.mjs)     | A1–A6              | PostgreSQL generation backfill, failure injection, paired operation receipts, client cutoffs and cross-language delegation state                                                                               |
| [Browser](browser/README.md)                   | I1, I7, I8         | Real screens, callbacks, isolated device handles, enrollment, recovery, refresh races and refusal of unsupported factors                                                                                       |
| [Enrollment and member pages](admissions.mjs)  | I2, P5             | Invitation scope and recipient, policy changes during admission, exact verified domains, public login without grants, retry counts, direct tuples, cursor binding and fresh authorization on every page        |
| [Enterprise](enterprise/README.md)             | I2, I3, I5, I6     | SCIM-only admission, same email across two subjects, strict SAML/OIDC, replay of an earlier activation and continued access in an independent workspace                                                        |
| [Product timeout changes](timeout.mjs)         | I4                 | Product-owned compare-and-set, authorized admin, out-of-range and stale changes, immutable deadlines on refresh, tighter policy on three clients and continued access in the other workspace                   |
| [Revocation](cutoffs.mjs)                      | I5, I6, I8         | Cross-process first use after commit, rejected late callback, sibling and fresh login survival, client and subject isolation, rollback on receipt failure and refusal when the revocation store is unavailable |
| [Provider behavior](issuer-revoke.mjs)         | I5, I6, I8         | Exact token, retired predecessor, dropped refresh replies, independent siblings and removal of the original identity-provider session                                                                          |
| [Session persistence](../sessions/README.md)   | I4, I5, I6, I8     | Encrypted state, deterministic provider failures, contested refresh, revocation and deactivation races                                                                                                         |

The directory run adds a logical agent through the managed membership API alongside the three humans. The fixture identifies its stable reference in the product registry. Both SDKs must return the same four principals on plain and enriched pages. Only the human entries can have display names. Removing the reader prevents both continuations even when the profile service is unavailable. This proves directory classification. Agent sign-in has its own qualification.

Each public pair runs in separate processes. The first TypeScript process uses the Promise entry point and the second position uses Effect when it runs TypeScript. The Go worker calls the public package. A product reauthenticates the handle for each request. A principal lasts only for a bounded request. The held-principal test deliberately retries after a committed cutoff.

The lab starts from the v0.5 database layout, stages the new schema and verifies refusal of the wrong reader protocol on either side of activation. It uses a dedicated runtime database role. The administrator observes the graph, stored decisions, SIEM delivery rows and revocation receipts separately. The lab can cut access to its own disposable databases and graph. It never takes credentials for a product or a shared service.

The private Railway worker runs the public pair matrix through the same script in process mode. It reports language pairs, client profiles, completed SDK calls and aggregate counts of decisions and audit events. A test failure does not report credentials or raw provider errors. The count is a completeness check. The browser and customer-directory jobs have separate results. The [authority probe](authority.mjs) requires a complete requested and completed decision pair and a SIEM delivery record for each event. It checks the recorded executor, grantor, initiating identity and lineage independently of the SDK responses. A disposable [Go host](../../sdk/go/testdata/spiffe-host/main.go) verifies mutual TLS peers using a temporary CA, rejects ambiguous and untrusted certificates and supplies the observed SPIFFE ID and key binding through the test controller. It exercises the host adapter boundary with two keys for one workload. Running a SPIRE control plane and isolating product tasks remain deployment responsibilities.

## OAuth and PKCE

Run `pnpm run test:oauth` for the [resource server matrix](oauth.mjs). It starts fresh local services and tests the public Go, TypeScript Promise and Effect entry points. `pnpm run test:identity` also runs this matrix. The [release consumer](../release/consumer.mjs) repeats it against the installed module ZIP and npm tarball and compiles the [device](../../docs/content/guides/identity/devices.md) and [resource](../../docs/content/guides/identity/oauth.md) examples. Use the [paired rehearsal](../release/README.md) for candidate archives.

| Test                                          | What it proves                                                                                                                                                                                                                                                                                                                                            |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ZITADEL authorization code                    | S256 sign-in succeeds. A wrong verifier and a repeated code fail. Sending the resource at both endpoints still produces a project token without the URL in the tested configuration. Recheck that observation on issuer upgrades.                                                                                                                         |
| [Loopback OAuth provider](oauth-provider.mjs) | A public client completes a real S256 exchange for an opaque token. A scope limits a workspace owner. Revoking the token at the authorization server blocks both a held actor and new authentication. The original local session continues to work.                                                                                                       |
| Controllable JWT and opaque issuer            | Test separate issuers, mismatched product, environment, audience, subject, client, tenant, grant, runtime and credential type. Check consent loss, issuer outage, revocation during a decision, membership removal, client cutoffs and audit delivery. A late authentication refusal must share the earlier allow's request ID and reach the SIEM outbox. |
| Shared SDK fixtures                           | [RFC 7636 Appendix B](../../contracts/fixtures/pkce.json) and [resource validation cases](../../contracts/fixtures/oauth-resource.json) run in Vitest and Go, including invalid type, times, proof requirements and audience cardinality.                                                                                                                 |

The authorization server runs in memory on loopback solely for the test. The fixture automates consent for a test identity and passes a trusted grant record to each worker. A product must establish its own authenticated issuance link. The fixture checks that the audit events and SIEM outbox omit session handles, bearer tokens, verifiers and client secrets.

The initial local run used Node 24.13.1, pnpm 12.10.1, Go 1.24.3, Docker 28.1.1, PostgreSQL 17.11, ZITADEL 4.19.4, OpenFGA 1.22.0 and the development dependency `oidc-provider` 9.13.3. The installed run completed 563 worker calls across nine combinations. The run used the following commands with an empty, temporary archive directory and no release tag or publication.

```sh
pnpm install --frozen-lockfile
pnpm run test:identity
work=$(mktemp -d)
export work
pnpm --filter @techsavvyash/heimdall-sdk pack --pack-destination "$work"
python3 tests/release/archive.py "$work"
python3 tests/release/archive.py --compare "$work"/*.tgz "$work"/*.zip "$work"/*.tar.gz
node --input-type=module <<'JS'
import { releaseFiles } from "./tests/release/candidate.mjs"
import { installCurrent } from "./tests/release/install.mjs"
import { runOAuth } from "./tests/identity/oauth.mjs"

const dir = process.env.work
const installed = await installCurrent(dir + "/consumer", releaseFiles(dir))
await runOAuth(installed)
JS
```

These probes contribute evidence to [release qualification](../acceptance/README.md).
