---
title: Run the demo
---

Sign in as a reader and try to publish a document. Then switch to a publisher and repeat the same action. The demo runs locally and lets you switch between TypeScript and Go without signing in again.

## Before you start

Use Docker, OpenSSL, Node.js 24 and pnpm 12.10.1. The Go backend also requires Go 1.24 or newer. These commands use the [v0.6.0 example applications](https://github.com/techsavvyash/heimdall/tree/sdk/go/v0.6.0/examples) and their deployment files.

```sh
git clone --depth 1 --branch sdk/go/v0.6.0 https://github.com/techsavvyash/heimdall.git
cd heimdall
pnpm install --frozen-lockfile
```

Choose **Docker Compose** for a local run or **Helm** to try Kubernetes. Both use the same ports. Run only one stack at a time.

## Docker Compose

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

## Helm with Kind

Use Docker, Helm, Kind, OpenSSL and a kubectl version compatible with Kubernetes 1.35. The verified setup used Kind 0.31.0 and Helm 3.22.1 with the pinned Kubernetes 1.35.8 image. Stop Compose first to free the same loopback ports. The launcher creates a dedicated Kind cluster and kubeconfig, provisions PostgreSQL in `heimdall-db` and installs the chart in `heimdall`. The initial install contains the ZITADEL operator account and infrastructure, with fixture provisioning disabled.

```sh
deploy/local/cluster/demo.sh start
deploy/local/cluster/demo.sh enable-fixture
HEIMDALL_DEMO_STACK=helm pnpm run demo:seed
HEIMDALL_DEMO_STACK=helm pnpm run demo:ts
```

To switch applications, stop the running app and use `HEIMDALL_DEMO_STACK=helm pnpm run demo:go`. Pass `HEIMDALL_DEMO_STACK=helm` on every seed and app command for this stack.

## Sign in and publish

Open [Documents](http://127.0.0.1:18116) and use the identifier and password from your private `accounts.json`. The file has records named `owner`, `reader` and `publisher`. Each record contains an `identifier`, `password` and ZITADEL user `id`.

| Stack | Private directory under `deploy/local/secrets/` |
| --- | --- |
| Compose | `demo/` |
| Helm | `kind/demo/` |

1. Sign in with the `reader` account. The workspace guide opens. Select **Publish document** and expect **Access denied**.
2. Select **Sign out**. The SDK revokes the current session and the application clears the session cookies. **Open workspace** now requires sign-in.
3. Sign in with the `publisher` account. Select **Publish document** and expect a confirmation with a receipt. The SDK durably records authorization decisions for both attempts.

Both applications listen at the exact same browser origin. You can leave a reader or publisher signed in, stop one process and start the other with the same stack. Select **Open workspace** to reuse the existing session from the shared database. Sign out when you want to change accounts.

Keep `accounts.json` and `runtime.json` private. The seed writes `runtime.json` for both app commands. It contains the fixed workspace ID, client configuration and runtime credentials, including the session storage key. The seed's operator credential stays separate from the application. If you run the seed again, it checks the existing provider resources and workspace grants against their recorded state.

## How the stack works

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

## Stop or restart

- If an address is in use, stop the other Documents process or infrastructure stack. Use `127.0.0.1` in the browser and keep the listed ports when running the demo.
- If sign-in or a protected page is unavailable, check the stack's readiness first. The issuer discovery response at `http://127.0.0.1:8088/.well-known/openid-configuration` should advertise `http://127.0.0.1:8088`. The Login readiness endpoint is `http://127.0.0.1:8088/ui/v2/login/ready`. Inspect Compose service status or the Kind port-forward logs in `deploy/local/secrets/kind/` if either request fails.
- If the seed reports drift or an unresolved operation, keep the local seed files and database together. Inspect the operation before retrying, especially after a possible remote write. See [Recover a write](operations/recovery).
- For Compose, run `docker compose -f compose.yaml -f compose.fixture.yaml stop` from `deploy/local` to pause it. Run the same `up -d --wait` command to resume. Compose keeps the PostgreSQL volume and `init.sh` reuses the local credentials. A deliberate reset with `down --volumes` deletes both service databases and the Documents database inside that project's volume. Move only the matching `deploy/local/secrets/demo/` seed directory aside before reseeding a fresh stack.
- For Kind, run `deploy/local/cluster/demo.sh upgrade` to repeat the current Helm install and restart its loopback forwards. The database volume, Secret values and fixture selection are reused. Run `deploy/local/cluster/demo.sh stop` to stop the forwards and delete the verified demo cluster and its database. It removes its kubeconfig and the generated account, runtime and seed state files from `deploy/local/secrets/kind/demo/`. It preserves Compose's separate seed directory, the shared local keys created by `init.sh` and other local files.

## Build your own version

The demo includes a [permission manifest](https://github.com/techsavvyash/heimdall/blob/sdk/go/v0.6.0/examples/ledger/documents/manifest.json), a [TypeScript backend](https://github.com/techsavvyash/heimdall/tree/sdk/go/v0.6.0/examples/ledger/documents) and a [Go backend](https://github.com/techsavvyash/heimdall/tree/sdk/go/v0.6.0/examples/support/cmd/documents). Start with [SDK setup](sdk/index) to use your own issuer, callbacks and credentials.
