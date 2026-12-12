---
title: Deploy Heimdall and run Documents
---

Heimdall runs inside each product process. Compose and Helm deploy ZITADEL, its Login UI and OpenFGA. The Documents demo uses one product, one ZITADEL project and web client, one OpenFGA store and one PostgreSQL product database for both the TypeScript and Go applications.

## Run the Documents demo

From the repository root, run `nvm use` and `pnpm install --frozen-lockfile`. The demo uses Go 1.24 or newer for the Go app. Choose one infrastructure stack at a time.

### Docker Compose

Use Docker Compose v2 with `up --wait` and OpenSSL. The fixture overlay enables the operator credential used by the explicit seed command.

```sh
(
  cd deploy/local
  ./init.sh
  docker compose -f compose.yaml -f compose.fixture.yaml up -d --wait
)
pnpm run demo:seed
pnpm run demo:ts
```

To run the Go app, stop the TypeScript app with Ctrl+C and run `pnpm run demo:go` from the repository root.

### Helm in a disposable Kind cluster

Use Docker, Helm, Kind, OpenSSL and a kubectl version compatible with Kubernetes 1.35. The verified setup used Kind 0.31.0 and Helm 3.22.1 with the pinned Kubernetes 1.35.8 image. Stop Compose first to free the same loopback ports. The launcher creates a dedicated Kind cluster and kubeconfig, provisions PostgreSQL in `heimdall-db` and installs the chart in `heimdall`. The initial install contains the ZITADEL operator account and infrastructure, with fixture provisioning disabled.

```sh
deploy/local/cluster/demo.sh start
deploy/local/cluster/demo.sh enable-fixture
HEIMDALL_DEMO_STACK=helm pnpm run demo:seed
HEIMDALL_DEMO_STACK=helm pnpm run demo:ts
```

To switch applications, stop the running app and use `HEIMDALL_DEMO_STACK=helm pnpm run demo:go`. Pass `HEIMDALL_DEMO_STACK=helm` on every seed and app command for this stack.

### Sign in, read and publish

Open [Documents](http://127.0.0.1:18116) and use the identifier and password from your private `accounts.json`. The file has records named `owner`, `reader` and `publisher`. Each record contains an `identifier`, `password` and ZITADEL user `id`.

| Stack | Private directory under `deploy/local/secrets/` |
| --- | --- |
| Compose | `demo/` |
| Helm | `kind/demo/` |

1. Sign in with the `reader` account. The workspace field guide opens. Select **Publish document** and expect **Access denied**.
2. Select **Sign out**. The SDK revokes the current session and the application clears the session cookies. **Open workspace** now requires sign-in.
3. Sign in with the `publisher` account. Select **Publish document** and expect a confirmation with a receipt. The SDK durably records authorization decisions for both attempts.

Both applications listen at the exact same browser origin. You can leave a reader or publisher signed in, stop one process and start the other with the same stack. Select **Open workspace** to reuse the existing session from the shared database. Sign out when you want to change accounts.

Keep `accounts.json` and `runtime.json` private. The seed writes `runtime.json` for both app commands. It contains the fixed workspace ID, client configuration and runtime credentials, including the session storage key. The seed's operator credential stays separate from the application. If you run the seed again, it checks the existing provider resources and workspace grants against their recorded state.

### How the stack works

| Local endpoint | Role |
| --- | --- |
| `http://127.0.0.1:18116` | Documents in TypeScript or Go |
| `http://127.0.0.1:8088` | ZITADEL issuer and Login UI |
| `http://127.0.0.1:8089` | OpenFGA |
| `127.0.0.1:55432` | PostgreSQL |

The example uses these fixed loopback endpoints. Caddy routes the issuer API and `/ui/v2/login/` on the same origin. ZITADEL and OpenFGA have separate PostgreSQL databases and roles. The demo's SDK storage is in its own database, shared by both applications. The Documents page owns the sign-in UI and calls the SDK's password and callback steps.

```mermaid
sequenceDiagram
    participant B as Browser
    participant A as Documents app
    participant H as Embedded Heimdall SDK
    participant Z as ZITADEL
    participant P as PostgreSQL
    participant F as OpenFGA

    B->>A: Submit identifier and password
    A->>H: Begin sign-in and advance password step
    H->>Z: Verify credentials and start OIDC callback
    A-->>B: Redirect to Documents callback
    B->>A: Open callback
    A->>H: Complete the browser-bound callback
    H->>Z: Exchange code and verify identity
    H->>P: Store session
    A-->>B: Set opaque session cookie
    B->>A: Read or publish
    A->>H: Authenticate session and require workspace permission
    H->>P: Read session and workspace state
    H->>F: Check the requested permission
    H->>P: Commit authorization audit
    A-->>B: Return the authorized page or deny the request
```

The demo rejects other Host headers and cross-origin form submissions. Workspace scope comes from `runtime.json`. The callback is browser-bound and pinned to `http://127.0.0.1:18116/callback`. Cookies are HTTP-only and this HTTP transport profile is intended for loopback. Keep the fixture credentials and infrastructure ports on your machine.

### Restart, stop and troubleshoot

- If an address is in use, stop the other Documents process or infrastructure stack. Use `127.0.0.1` in the browser and keep the listed ports when running the demo.
- If sign-in or a protected page is unavailable, check the stack's readiness first. The issuer discovery response at `http://127.0.0.1:8088/.well-known/openid-configuration` should advertise `http://127.0.0.1:8088`. The Login readiness endpoint is `http://127.0.0.1:8088/ui/v2/login/ready`. Inspect Compose service status or the Kind port-forward logs in `deploy/local/secrets/kind/` if either request fails.
- If the seed reports drift or an unresolved operation, keep the local seed files and database together. Inspect the operation before retrying, especially after a possible remote write. See [[review/contracts/state|the recovery and migration contract]].
- For Compose, run `docker compose -f compose.yaml -f compose.fixture.yaml stop` from `deploy/local` to pause it. Run the same `up -d --wait` command to resume. Compose keeps the PostgreSQL volume and `init.sh` reuses the local credentials. A deliberate reset with `down --volumes` deletes both service databases and the Documents database inside that project's volume. Move only the matching `deploy/local/secrets/demo/` seed directory aside before reseeding a fresh stack.
- For Kind, run `deploy/local/cluster/demo.sh upgrade` to repeat the current Helm install and restart its loopback forwards. The database volume, Secret values and fixture selection are reused. Run `deploy/local/cluster/demo.sh stop` to stop the forwards and delete the verified demo cluster and its database. It removes its kubeconfig and the generated account, runtime and seed state files from `deploy/local/secrets/kind/demo/`. It preserves Compose's separate seed directory, the shared local keys created by `init.sh` and other local files.

## Kubernetes with Helm

Use Kubernetes 1.27 or newer and install the chart once per environment. The chart and Compose pin ZITADEL and Login 4.19.4, OpenFGA 1.22.0 and Caddy 2.11.8 by digest. Compose includes PostgreSQL 17.11. The chart uses your existing PostgreSQL server. Multiple products share the infrastructure and have separate ZITADEL projects, OpenFGA stores and SDK database roles. The chart never seeds sample projects, users or graph grants. A clean ZITADEL installation creates an instance administration account with the password you supply.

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

### Upgrades and recovery

Keep the same issuer, database ownership, DNS and Secret references on ordinary upgrades. Helm waits for a pre-install or pre-upgrade migration Job. The Job runs ZITADEL initialization before setup and applies the OpenFGA migrations. A failed Job blocks installation or replacement of the runtime workloads. Existing workloads can still be active during an upgrade, so follow the maintenance procedure before changing versions.

1. Review supported upgrade paths and migration compatibility for both service images. Back up the ZITADEL, OpenFGA and product databases and the secrets needed to recover them. Record product model IDs, policy versions, database migration versions and current image digests.
2. Rehearse on a copy. When the old runtime cannot safely use the new schema, pause product authorization writers and drain their outstanding calls, then stop the old infrastructure writers before applying the new migration. Preserve the managed lifecycle gate for scopes with uncertain dispatched writes.
3. Apply the Helm upgrade. If it fails, inspect the retained `<release>-migrate` Job and its `zitadel-init`, `zitadel-setup` and `openfga-migrate` container statuses. Confirm which migrations committed before retrying or selecting images. Retry after resolving the failure, with the same keys and databases. A Helm release rollback cannot rewind either database schema.
4. After restoring a backup, keep protected work and replay paused while you reconcile the restored SDK operation journals, provider identities, OpenFGA grants, sessions and audit delivery. For an uncertain graph write, prove quiescence across possible writers and outstanding service requests before reconciling and reopening the affected scope. An elapsed timeout or a successful read alone cannot establish quiescence. See [[review/contracts/state|the recovery and migration contract]].
5. Verify public discovery, Login, graph checks and audit acceptance before reopening traffic.

For an incompatible or partial schema migration, recover with the rehearsed compatible release or restore coordinated backups. Avoid automatic rollback across schema changes. Changing a Secret in place may require rolling the affected workload to reload it. Preserve the ZITADEL master key with the corresponding backups. Coordinate replacement of an expiring Login RSA certificate with both Login and API rollouts, and retain the required keys through recovery.
