---
title: Deploy ZITADEL and OpenFGA
---

Heimdall runs inside the TypeScript or Go product process. Docker Compose and Helm deploy the shared ZITADEL API, ZITADEL Login UI and OpenFGA infrastructure. They leave product registration, SDK migrations, initial workspace ownership and application deployment to the product operator.

Both deployment profiles pin ZITADEL and Login 4.19.4, OpenFGA 1.22.0 and Caddy 2.11.8 by image digest. Compose includes PostgreSQL 17.11. Helm uses an existing PostgreSQL server. The public issuer serves discovery, OIDC and provider APIs from the same origin as `/ui/v2/login/`. Caddy sends API requests to ZITADEL over HTTP/2 and routes Login requests to the Login service.

## Docker Compose

Use Docker Compose v2 with `up --wait`, OpenSSL and the repository's Node and pnpm versions. Run these commands from the repository root.

```sh
cd deploy/local
./init.sh
docker compose up -d --wait
```

| Endpoint | Address |
| --- | --- |
| Public issuer and Login | `http://127.0.0.1:8088` |
| OpenFGA HTTP | `http://127.0.0.1:8089` |
| PostgreSQL | `127.0.0.1:55432` |

Compose binds each published port to loopback. Set `HEIMDALL_LOCAL_ISSUER_PORT`, `HEIMDALL_LOCAL_OPENFGA_PORT` or `HEIMDALL_LOCAL_POSTGRES_PORT` before first startup if you need different ports. Use the same issuer throughout provisioning and sign-in. The issuer must exactly match what discovery advertises, including its scheme and port.

PostgreSQL creates the `zitadel` and `openfga` databases and their independent owner roles on first startup. ZITADEL's initialization and setup jobs run in order before its API starts. OpenFGA starts after its datastore migration succeeds. The public issuer becomes ready after the API and Login UI are ready.

`init.sh` generates the database passwords, master key, Login keypair, cookie signing secret and OpenFGA key. The ignored `deploy/local/.env` points to `secrets/stack.env`. Repeated runs reuse the existing key material. Keep the secrets directory with the database volume across restarts. Use `docker compose stop` to pause the stack or `docker compose down` to remove the containers while keeping the database volume. The operator account created by ZITADEL uses the generated initial password.

Check the issuer once the stack reports readiness.

```sh
curl -fsS http://127.0.0.1:8088/.well-known/openid-configuration | jq -r .issuer
curl -fsS http://127.0.0.1:8088/ui/v2/login/ready
```

### Explicit example data

Use the fixture overlay only for disposable local development and integration testing. It makes an RSA key available to the seed operator by configuring its public certificate. Nothing is seeded during stack startup. Run these commands from the repository root.

```sh
docker compose -f deploy/local/compose.yaml -f deploy/local/compose.fixture.yaml up -d --wait
pnpm run demo:seed
pnpm run demo:ts
```

To run the Go application, use `pnpm run demo:go`. Both examples use the same infrastructure with their own product audiences and OpenFGA stores. Sample configuration and credentials are written to `deploy/local/secrets/demo/`. Repeat `pnpm run demo:seed` against the same stack to verify the seeded state. Use the same two Compose files when restarting fixture services.

Keep the fixture operator key and initial administrator password outside the running product applications. The Login UI has its own key, restricted to `IAM_LOGIN_CLIENT`. If you are building a disposable headless sign-in test, sign the Login API assertion separately with `deploy/local/secrets/login.key` and subject `login-client`. For fixture provisioning, sign with `deploy/local/secrets/fixture-admin.key` and subject `heimdall-fixture-admin`. These are short-lived RS256 Bearer assertions for the provider APIs. Set matching key ID, issuer and subject, and use the public issuer URL as the token audience. Supply the target organization ID for organization-scoped calls. [ZITADEL system API authentication](https://zitadel.com/docs/apis/introduction)

A deliberate local reset deletes the Compose database volume and its identities, graph data and all product databases stored there. Stop any example applications before running `docker compose down --volumes` with the files you used to start the stack. To reinitialize with fresh credentials, remove `deploy/local/.env` and the local stack's generated secret files after deleting the volume. The separate `secrets/kind/` directory contains the Kubernetes demo state and can be kept separately.

## Kubernetes with Helm

Use Kubernetes 1.27 or newer. Install the chart once per environment. Multiple products share the infrastructure and have separate ZITADEL projects, OpenFGA stores and SDK database roles. The chart never seeds sample projects, users or graph grants. A clean ZITADEL installation creates an instance administration account with the password you supply.

1. Create the namespace and prepare external PostgreSQL. Create dedicated `zitadel` and `openfga` database login roles. Make each role the owner of its dedicated database with the permissions needed for schema migrations. Deny other database roles access by revoking `CONNECT` from `PUBLIC` in each database. Give SDK product storage separate database credentials and run its migrations through the product deployment.
2. Create the required Secrets in the release namespace through your secret-management tooling. Pin the values across installations and repeat upgrades.
3. Set the issuer DNS name and configure TLS termination. Enable the chart Ingress, or route the issuer host to the `<release>-edge` ClusterIP Service on port 8080 using your existing TLS proxy. Set up HTTP-to-HTTPS redirects at that ingress or proxy. Do not publish the OpenFGA, ZITADEL API, Login or PostgreSQL service directly.

| Default Secret name | Required key | Purpose |
| --- | --- | --- |
| `heimdall-zitadel-database` | `password` | Password for the ZITADEL database role |
| `heimdall-openfga-database` | `uri` | PostgreSQL URI for the OpenFGA database role, including its TLS configuration |
| `heimdall-zitadel-masterkey` | `masterkey` | Exactly 32 characters used to encrypt provider state |
| `heimdall-zitadel-admin` | `password` | Password for the first ZITADEL instance administrator |
| `heimdall-login-service-key` | `tls.crt`, `tls.key` | RSA certificate/key pair for the ID provider's `login-client` identity |
| `heimdall-login-cookie` | `cookie-secret` | At least 32 random characters used for Login UI session cookies |
| `heimdall-openfga` | `api-key` | OpenFGA preshared service key |
| `heimdall-issuer-tls` | `tls.crt`, `tls.key` | Certificate and key for the issuer hostname when the chart Ingress is enabled |

Use a password that meets the provider's password policy for the instance administrator. Only the setup Job receives it. The ZITADEL API receives just the public Login certificate. The Login pod receives just the private Login key and cookie secret. Use different keypairs for Login API authentication and issuer TLS. To handle a private database CA, reference existing Secrets with a `ca.crt` key via `postgres.zitadel.caSecret` and `postgres.openfga.caSecret`. Configure `sslmode=verify-full&sslrootcert=/run/database-ca/ca.crt` in the OpenFGA URI when using that mount. [ZITADEL Login client setup](https://zitadel.com/docs/self-hosting/manage/login-client)

Example production values, with Secret references matching the defaults.

```yaml
issuer:
  host: identity.example.org
  port: 443
  tls: true
ingress:
  enabled: true
  className: your-ingress-class
postgres:
  zitadel:
    host: postgresql.example.org
    sslMode: verify-full
    caSecret: heimdall-postgres-ca
  openfga:
    caSecret: heimdall-postgres-ca
```

```sh
helm lint ./deploy/helm/heimdall --values /path/to/heimdall-values.yaml
helm template heimdall ./deploy/helm/heimdall --namespace identity \
  --values /path/to/heimdall-values.yaml
helm upgrade --install heimdall ./deploy/helm/heimdall --namespace identity \
  --values /path/to/heimdall-values.yaml --wait --timeout 12m
```

The issuer hostname must resolve for browsers and for product backends making OIDC calls. ZITADEL also uses that origin when it generates redirects. OpenFGA is internal at `http://heimdall-openfga.identity.svc.cluster.local:8080` for this release and namespace. Its NetworkPolicy defaults to the release namespace. For a product namespace, configure the chart's `networkPolicy.openfgaClientNamespaceLabels` selector and distribute the OpenFGA service credential through your secret manager.

### Disposable Kubernetes demo

Use Docker, Kind 0.33, Helm, kubectl compatible with Kubernetes 1.35 and OpenSSL. Stop the Compose stack first because the demo uses the same three loopback ports. The launcher creates a dedicated Kind cluster and kubeconfig, deploys PostgreSQL in the separate `heimdall-db` namespace and creates the chart's required Secrets. It installs into the `heimdall` namespace. The initial install has no fixture identities or product data.

```sh
deploy/local/cluster/demo.sh start
deploy/local/cluster/demo.sh enable-fixture
HEIMDALL_DEMO_STACK=helm pnpm run demo:seed
HEIMDALL_DEMO_STACK=helm pnpm run demo:ts
```

Use `HEIMDALL_DEMO_STACK=helm pnpm run demo:go` to run the Go example. The Helm demo stores its product configuration in `deploy/local/secrets/kind/demo/` so it can coexist with the Compose seed on disk. Use `deploy/local/cluster/demo.sh upgrade` to repeat the current install and reestablish the port forwards. The same namespace, database volume, Secret values and fixture selection are reused. Run `deploy/local/cluster/demo.sh stop` to delete the demo cluster and all of its product state. This retains the Compose stack and the key material generated by `deploy/local/init.sh`.

### Upgrades and recovery

Keep the same issuer, database ownership, DNS and Secret references on ordinary upgrades. Helm waits for a pre-install or pre-upgrade migration Job. The Job runs ZITADEL initialization before setup and applies the OpenFGA migrations. A failed Job blocks installation or replacement of the runtime workloads. Existing workloads can still be active during an upgrade, so follow the maintenance procedure before changing versions.

1. Review supported upgrade paths and migration compatibility for both service images. Back up the ZITADEL, OpenFGA and product databases and the secrets needed to recover them. Record product model IDs, policy versions, database migration versions and current image digests.
2. Rehearse on a copy. When the old runtime cannot safely use the new schema, pause product authorization writers and drain their outstanding calls, then stop the old infrastructure writers before applying the new migration. Preserve the managed lifecycle gate for scopes with uncertain dispatched writes.
3. Apply the Helm upgrade. If it fails, inspect the retained `<release>-migrate` Job and its `zitadel-init`, `zitadel-setup` and `openfga-migrate` container statuses. Confirm which migrations committed before retrying or selecting images. Retry after resolving the failure, with the same keys and databases. A Helm release rollback cannot rewind either database schema.
4. After restoring a backup, keep protected work and replay paused while you reconcile the restored SDK operation journals, provider identities, OpenFGA grants, sessions and audit delivery. For an uncertain graph write, prove quiescence across possible writers and outstanding service requests before reconciling and reopening the affected scope. An elapsed timeout or a successful read alone cannot establish quiescence. See [[review/contracts/state|the recovery and migration contract]].
5. Verify public discovery, Login, graph checks and audit acceptance before reopening traffic.

For an incompatible or partial schema migration, recover with the rehearsed compatible release or restore coordinated backups. Avoid automatic rollback across schema changes. Changing a Secret in place may require rolling the affected workload to reload it. Preserve the ZITADEL master key with the corresponding backups. Coordinate replacement of an expiring Login RSA certificate with both Login and API rollouts, and retain the required keys through recovery.
