---
title: Kubernetes with Helm
---

Deploy ZITADEL, Login UI and OpenFGA in your cluster. For a disposable local cluster, use [the Kind demo](demo#helm-with-kind). These commands use the [v0.6.0 chart](https://github.com/techsavvyash/heimdall/tree/sdk/go/v0.6.0/deploy/helm/heimdall) from the release checkout.

## Prepare the cluster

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

## Install the chart

Save these example values in your deployment configuration. Replace the hostnames, Ingress class and Secret references for your cluster.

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

## Upgrades and recovery

Keep the same issuer, database ownership, DNS and Secret references on ordinary upgrades. Helm waits for a pre-install or pre-upgrade migration Job. The Job runs ZITADEL initialization before setup and applies the OpenFGA migrations. A failed Job blocks installation or replacement of the runtime workloads. Existing workloads can still be active during an upgrade, so follow the maintenance procedure before changing versions.

1. Review supported upgrade paths and migration compatibility for both service images. Back up the ZITADEL, OpenFGA and product databases and the secrets needed to recover them. Record product model IDs, policy versions, database migration versions and current image digests.
2. Rehearse on a copy. When the old runtime cannot safely use the new schema, pause product authorization writers and drain their outstanding calls, then stop the old infrastructure writers before applying the new migration. Preserve the managed lifecycle gate for scopes with uncertain dispatched writes.
3. Apply the Helm upgrade. If it fails, inspect the retained `<release>-migrate` Job and its `zitadel-init`, `zitadel-setup` and `openfga-migrate` container statuses. Confirm which migrations committed before retrying or selecting images. Retry after resolving the failure, with the same keys and databases. A Helm release rollback cannot rewind either database schema.
4. After restoring a backup, keep protected work and replay paused while you reconcile the restored SDK operation journals, provider identities, OpenFGA grants, sessions and audit delivery. For an uncertain graph write, prove quiescence across possible writers and outstanding service requests before reconciling and reopening the affected scope. An elapsed timeout or a successful read alone cannot establish quiescence. See [Write recovery](operations/recovery).
5. Verify public discovery, Login, graph checks and audit acceptance before reopening traffic.

For an incompatible or partial schema migration, recover with the rehearsed compatible release or restore coordinated backups. Avoid automatic rollback across schema changes. Changing a Secret in place may require rolling the affected workload to reload it. Preserve the ZITADEL master key with the corresponding backups. Coordinate replacement of an expiring Login RSA certificate with both Login and API rollouts, and retain the required keys through recovery.
