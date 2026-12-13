# Disposable issuer laboratory

Run from the repository root with Docker available locally and Node 24 selected.

```sh
nvm use
pnpm install --frozen-lockfile
node tests/issuer/probe.mjs
```

The probe reads [repository image pins](../../deploy/verification/versions.json) and
runs the same checks on two freshly bootstrapped databases. PostgreSQL runs in
memory on a private Docker network without a published port. ZITADEL publishes
only on loopback. The probe generates all credentials, uses separate
administrator and Login API credentials, and removes the temporary credential
files, containers and network. The second run deliberately fails after the
checks and verifies cleanup before accepting the failure. Successful output
contains only versions, statuses, field names and flags.

## Single-container verification

From the repository root, build and run the same probe with Docker used only
to start the outer container. The default image runs the issuer trials and then the paired binding proof. Select `--target issuer-lab` to run only the issuer trials.

```sh
node --test tests/issuer/process-stack.test.mjs
docker build --file tests/issuer/Dockerfile --tag heimdall-issuer-lab .
docker run --rm --network none heimdall-issuer-lab
```

For Railway, use the repository root as the build context and
`tests/issuer/Dockerfile` as the Dockerfile for a disposable service in an
isolated verification environment. Use one replica and set the restart policy
to Never. Leave the image entrypoint in place. Give the service no public or
private domain, TCP proxy, health check, volume, platform credentials or shared
service variables. Keep other workloads out of its Railway environment.
Use the deployment logs and exit status to collect evidence. A successful
trial exits zero after emitting the sanitized JSON with
`"runtime": "single-container"`, `"cleanRuns": 2` and
`"cleanupAfterSuccessAndInjectedFailure": true`. The default image must also emit `bindingProof` with all four ordered process pairs, the pinned SQL digest and every required check set to true.

PostgreSQL listens on loopback. The probe connects to ZITADEL over loopback
on a newly allocated high port. The pinned ZITADEL process listens on all
container interfaces. The isolated deployment and absent routing are part of
the test boundary. The fixture uses hostname-based machine identification and
disables the provider's cloud metadata fallback. The image declares no ingress
or volume and runs without Docker inside the container. It runs as an
unprivileged user and discards the service output streams. Credentials are generated in each run. The fixture
stops both services and removes the private temporary directory after success,
failure or cancellation. The combined job has a twelve-minute overall deadline.

For additional test probes, call `withProcessIssuer(callback)` from
`process-stack.mjs` inside the runner image. The callback receives the same
loopback issuer and the two bootstrap tokens, a separate disposable PostgreSQL
database URL backed by a non-superuser owner, and a cancellation signal.
Pass these values in memory and keep them out of results and hosted logs.

## Binding evidence fixture

Within either issuer stack callback, call `createBindingFixture(stack)` from
`binding-fixture.mjs`. It registers web and native clients in one project.
Pass a handle from `human(label)` into `login(handle, clientId)` and retain the
result in memory for `refresh(login)` or `retireSession(login)`. Each
`machine(label)` handle represents its own subject and one signing key. Use
`mint(handle)` and `deleteKey(handle)` with that handle. During setup the
fixture waits up to five seconds for the new key to appear in the issuer's
key search and checks its user and organization. A different registration,
malformed result or failed request stops setup immediately. Grant requests
and revocation checks run independently of this setup wait.

Login, refresh and mint results include evidence verified against the signed
token and provider introspection. The fixture derives the proof ID from the
actual code, refresh token or signed assertion. For a machine grant, the
evidence client ID identifies the machine subject. Authenticate the
application separately. The callback retains raw access tokens for liveness
checks through `introspect(accessToken)`. Keep tokens out of logs and files.

```sh
node --test tests/issuer/binding-fixture.test.mjs
docker run --rm --network none --env HEIMDALL_ISSUER_TEST_MODE=process \
  --entrypoint node heimdall-issuer-lab --test tests/issuer/binding-fixture.test.mjs
```

## Observations on December 12, 2026

Node 24.13.1, Docker CLI 28.1.1, Docker Engine 24.0.2, pinned ZITADEL 4.19.4 and
pinned PostgreSQL 17.11. Both clean runs passed, including cleanup after success
and after an injected failure.

| Case                                | Observed behavior                                                                                                                                                                                                                                                                                                                                     |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Same-project web and native clients | Both completed S256. Signed claims and introspection tied each issued token to the expected subject, shared project audience and registration. The provider rejected wrong clients in both directions, wrong verifiers, wrong callback URIs, authorization-code reuse and refresh-token reuse. Both clients rotated refresh tokens.                   |
| Provider session deletion           | Both previously refreshed access tokens became inactive. Both latest refresh tokens still minted active access. The independent subject's issued access and refresh continued to work. The introspection response omitted the session ID.                                                                                                             |
| Machine assertion binding           | Three keys across two machine subjects produced active tokens for the intended project. The provider rejected an unrelated project, a mismatched signing key, and a swapped subject. Repeating the same signed assertion produced another active access token. No issued access token or introspection response exposed the assertion signing key ID. |
| Machine key deletion                | The first grant after deletion returned HTTP 400 in one run and HTTP 200 in the other. Both reached `invalid_grant` within the five-second check window. Previously minted access tokens, including the one issued after deletion, stayed active. The remaining key on the same machine could still issue.                                            |
| Machine account disablement         | Access tokens from both keys on the disabled subject became inactive and new issuance failed. The second machine's old access and new issuance continued to work.                                                                                                                                                                                     |

The lab exercises provider behavior via a local HTTP driver. Device redirects,
browser UI, secure storage, SDK-bound login and credential revocation, strict
enterprise federation and Railway runtime checks remain separate. See the
[provider contract](../../docs/content/review/contracts/provider-trial.md) and
[qualification scenarios](../../docs/content/review/delivery/scenarios.md).
