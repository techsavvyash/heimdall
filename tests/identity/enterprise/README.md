# Enterprise identity fixture

This fixture uses the pinned ZITADEL 4.19.4 issuer lab with two isolated Keycloak 26.8.2 realms. It creates independent ZITADEL organizations and SCIM credentials. The same synthetic email resolves to two independently enrolled ZITADEL subjects. Keycloak signs and serves both upstream protocols. ZITADEL receives the real SAML and OIDC callbacks and verifies the intent.

## Run locally

Install Node 24, pnpm 12.10.1 and Java 21. Use the cached PostgreSQL and ZITADEL images pinned in `deploy/verification/versions.json`. Extract the Java server distribution to a temporary directory.

```sh
(
set -eu
enterprise_work=$(mktemp -d)
trap 'rm -rf "$enterprise_work"' EXIT
curl --fail --silent --show-error --location \
  --output "$enterprise_work/keycloak.tar.gz" \
  https://github.com/keycloak/keycloak/releases/download/26.8.2/keycloak-26.8.2.tar.gz
printf '%s  %s\n' \
  dd124787283918bc597628887168333465ee2a811a389e0003569e52be7e487f \
  "$enterprise_work/keycloak.tar.gz" | shasum -a 256 -c -
tar -xzf "$enterprise_work/keycloak.tar.gz" -C "$enterprise_work"
HEIMDALL_TEST_KEYCLOAK_HOME="$enterprise_work/keycloak-26.8.2" \
  node tests/identity/enterprise/probe.mjs
)
```

The checksum is the digest of the GitHub release asset. [Keycloak 26.8.2 release](https://github.com/keycloak/keycloak/releases/tag/26.8.2)

The local Docker path uses `host.docker.internal` for ZITADEL's upstream connection and keeps Keycloak bound to host loopback. For the single-container issuer lab, supply the same verified Keycloak installation under `HEIMDALL_TEST_KEYCLOAK_HOME` and run `node tests/identity/enterprise/probe.mjs --process`. The process lab binds the upstream to `127.0.0.2` and leaves ZITADEL and PostgreSQL on their existing loopback addresses. Each run copies the Keycloak distribution into a temporary directory for writable runtime state. The issuer helper discards the database and the fixture stops Keycloak after the callback.

## Test and trust boundary

Start the issuer with `enterpriseDirectory: true` to enable this case. The disposable issuer permits the one fixture IPv4 address for its OIDC backchannel. The Docker lab resolves the prescribed Docker host name from the same network as the issuer. The process lab uses the dedicated loopback address. The separate `databaseAdmin: true` option gives the trusted process callback an administrative database URL for preparing test databases in this disposable PostgreSQL cluster. The remaining pinned private, loopback, link-local and IPv6 restrictions stay in place. The SDK and deployed ZITADEL configuration retain their existing behavior. The browser driver follows only the configured issuer and upstream, and it stops before the expected application callback.

Private data stays in the trial. Bootstrap credentials, session proofs and signing keys are generated for each run. The test logs outcome categories and service versions. Rotation between trials gives each run new provider keys and credentials. It does not test key rotation during an active session. Retry setup by starting a fresh lab. Retry an interrupted sign-in by requesting a new intent. The event-replay control reuses an observed read-only event and verifies current authoritative status separately.

## SDK integration

Pass the credentials from `withIssuer` or `withProcessIssuer` to `withEnterpriseDirectories(stack, options, run)` after enabling `enterpriseDirectory` on that issuer invocation. Use `options.network = "docker"` for the Docker issuer and `"process"` when both processes share loopback. Supply `keycloakHome` and optionally a cancellation signal.

The run callback receives `{ stack, directories }`. Each of `directories.saml` and `directories.oidc` supplies its user subject, upstream subject, provider policy, organization ID and SCIM controls. Use `directory.scim.readerToken` for the read-only directory adapter. The writer and event reader have separate credentials. Feed the SDK's returned federation redirect to `directory.followRedirect(redirect, expectedCallback)`. It returns the callback URL for submission to the SDK. It checks the configured origin, performs the synthetic sign-in and stops before visiting the product callback.

The standalone probe verifies the provider's intent-to-session evidence and exercises scoped SCIM creation, update, disable, reactivation and deletion. It retrieves a historical activation again after a disable and checks the current user state independently. The probe waits for ZITADEL projections when reading activity after a directory write. SDK tests can use the direct mutation and lookup controls without waiting for that projection. The SDK's stale-event handling, product enrollment policy, session revocation and durable audit are exercised by their own tests using these controls.

## Local verification

The standalone provider probe ran on Node 24.13.1, OpenJDK 21.0.2 and Docker Engine 24.0.2 with the repository's pinned ZITADEL and PostgreSQL images. Both realms reached ZITADEL sessions with a verified intent. The SCIM writers for both organizations refused cross-directory reads. The read-only SCIM credentials could read their own directory and could not disable a user. The create, update, disable, reactivate, historical activation replay and delete observations passed for both protocols. The process and Docker network policies are checked by `node --test tests/identity/enterprise/enterprise-network.test.mjs tests/issuer/process-stack.test.mjs`.

This provider probe establishes the inputs and controls for SDK verification. The `--process` runtime, the mixed-SDK product transitions and Railway deployment need their own run evidence.

## Managed public SDK proof

Run the managed product lab locally after the frozen install and SDK build. Keycloak is only required in this local test. The Docker issuer trusts a generated root certificate for the trial. The public SDK still requires HTTPS for the upstream redirect. The fixture browser trusts that root on its scoped HTTPS client, and the unit test checks that ambient trust and other destinations are unaffected.

```sh
pnpm install --frozen-lockfile
pnpm run build
GOMAXPROCS=4 HEIMDALL_TEST_KEYCLOAK_HOME="/path/to/verified/keycloak-26.8.2" \
  node tests/identity/enterprise/managed.mjs
```

The Linux fixture runs without an external network after the image build. It adds a temporary customer identity provider to the test image, with Java 21 and a checksum-verified distribution.

```sh
docker build --file tests/issuer/Dockerfile --tag heimdall-qualification:local .
docker build --file tests/identity/enterprise/Dockerfile --tag heimdall-federation:local .
docker run --rm --network none heimdall-federation:local
```

The runner exercises TS→TS, TS→Go, Go→TS and Go→Go with independent processes. The second TypeScript process uses Effect. Each pair runs twice. North requires SAML on the first run and OIDC on the second. South uses the other protocol. Each run creates real managed workspaces and separate subjects with the same email. A cross-directory read and an attempted change by the read-only adapter must fail. An authorized SCIM name update must leave the enrollment and its single graph operation intact. The next authorization must add a fresh durable receipt. It checks strict target SSO against a pre-existing cross-workspace grant so missing membership cannot explain the refusal. It verifies SCIM-only enrollment through the approved activation event, direct OpenFGA membership and the persisted authorization receipt. It also checks an unmapped but valid federation account and strict SSO refusal for password, invitation enrollment and recovery.

The runner authenticates the same durable handle at the start of every protected or management request. For the SSO revocation controls, a peer's first authentication and refresh attempts start after a committed family revocation without a delay. The unaffected directory has its own credential and remains usable. The fixture also exercises a database privilege cut on the disposable revocation store, then restores the privilege. SCIM disable and deletion controls read the current authoritative directory state. A manager authenticated through the workspace’s strict SSO policy processes the durable disable and removes the managed membership. The peer releases an approved reactivation, then verifies that the old principal, handle, refresh and pending sign-in stay blocked. The pending flow completes fresh upstream authentication after reactivation to isolate the local cutoff, and the SDK refuses it before dispatching the product enrollment claim. Historical activation replay and directory ID corrections grant no role. A new approved activation grants only the current starting role. The sibling directory remains usable throughout.

Pass `--pair=ts-go` to reproduce one pair. On Linux CI, use `--process` in the isolated issuer lab with pinned PostgreSQL, ZITADEL and OpenFGA, the installed TypeScript SDK worker, `/app/identity-go`, Java 21, OpenSSL and the verified Keycloak archive. The Java provider listens on its dedicated loopback address, and CI does not change the tenant deployment or production image. The managed runner checks the result of the public SDK operations. This local run is separate from live Railway qualification.
