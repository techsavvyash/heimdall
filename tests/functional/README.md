# Reference product checks

Run these commands from the repository root with Node 24, pnpm 12.10.1,
Go 1.26.11, Python 3, OpenSSL, psql and Docker. Linux CI installs Chromium
with the additional `--with-deps` flag.

```sh
nvm use
pnpm install --frozen-lockfile
pnpm exec playwright install --only-shell chromium
pnpm run check:acceptance
pnpm run test:issuer
pnpm run test:functional
```

The functional command builds the SDKs and launches two products and the
pinned ZITADEL, PostgreSQL and OpenFGA images. It uses disposable data,
ephemeral loopback ports, a private certificate and generated credentials.
Chromium pins that run's certificate public key. On macOS a Go build overlay
loads the temporary root into test binaries. The system trust store stays
unchanged. Set `PLAYWRIGHT_CHANNEL=chrome` to exercise installed Chrome.

The browser starts at the product login endpoint. A separate driver submits
a verified fixture session to the real ZITADEL Login API. Chromium follows
the callback and keeps its Secure, HttpOnly session open across the checks.
The setup driver owns the bootstrap and Login API credentials. Both products
run with separate runtime and export database logins.

| Action in each product                                           | Independent check                                                                               |
| ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Submit a request before membership                               | HTTP 403 and the seeded row retains its PostgreSQL version                                      |
| Grant permission, then disable decision audit writes             | No business change when audit fails                                                             |
| Submit the authorized request from the browser                   | HTTP 204, a new row version and the expected actor before any other request can update that row |
| Hold a separate authorized write on a row lock                   | Read the durable allow receipt before membership removal                                        |
| Remove membership, then immediately retry in the same browser    | HTTP 403, an unchanged row version and a paired denial receipt                                  |
| Read Globex from the same browser                                | Only the expected Globex record appears, both before and after removal                          |
| Finish the already authorized request                            | The original write completes with its original receipt                                          |
| Submit an actual Ledger bearer to Support's protected export API | HTTP 401, followed by a successful request with Support's own token                             |

The primary browser coverage is Ledger on TypeScript and Support on Go.
Each product has one active process for these writes. The driver also runs
the discovery recovery and durable audit checks. It does not claim all four
two-process permutations, hosted login UI coverage, SCIM, enterprise login,
credential cutoffs or full release qualification. See the
[acceptance inventory](../acceptance/README.md) for separate requirements.

The setup negative control changed the browser's expected success from
204 to 403 in a disposable checkout. The command exited nonzero at
`Browser business operation`. Restoring the expectation and rerunning the
suite exercised the successful path. Keep the failure and the corrected run
distinct when recording evidence.

For the two deployed verification apps, run the following command after both
deployments succeed. Supply Ledger's deployment ID first and Support's second.

```sh
node tests/functional/deployed.mjs "$LEDGER_DEPLOYMENT" "$SUPPORT_DEPLOYMENT"
```

This read-only check verifies the running revisions, anonymous refusal,
distinct registrations, correct issuer, callback origins, S256, and binding
cookie attributes without submitting login credentials. Authenticated
provider and browser results must be recorded separately.
