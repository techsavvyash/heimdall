---
title: SDK setup
---

Configure Heimdall once per product and environment. For example, Documents in production has its own ZITADEL project, OpenFGA store and storage keys. Every backend serving it uses the same configuration. Heimdall runs inside those backends.

To try a preconfigured application first, [run the demo](demo).

## What you need

| Component | What to configure |
| --- | --- |
| ZITADEL | A project audience, a confidential web client with an exact HTTPS callback, and a Login API credential for your server. Keep the ZITADEL API audience separate from the project audience. |
| OpenFGA | A store and a pinned authorization model for the product. Heimdall checks current memberships and relationships here. |
| PostgreSQL | A writable primary for sessions, revocation, audit records and managed changes. Prepare the [database and runtime grants](operations/index) before opening traffic. |
| Application | Your routes, enrollment policy, permissions, business data and secret storage. |

Sharing infrastructure across products is fine. [Separate their projects, stores and credentials](access/tenancy) so a role in one product gives no access to another.

## Define the permissions

Save this example as `manifest.json` and replace the callback URL with one registered to your app. A **workspace** is one tenant of the product. A reader in one workspace can be a publisher in another.

```json
{
  "schemaVersion": 1,
  "productId": "documents",
  "version": 1,
  "clients": {
    "web": { "redirectUris": ["https://docs.example.com/auth/callback"] }
  },
  "permissions": ["document.read", "document.publish"],
  "roles": {
    "owner": ["document.read", "document.publish"],
    "reader": ["document.read"],
    "publisher": ["document.read", "document.publish"]
  },
  "ownerRole": "owner",
  "delegation": { "owner": ["reader", "publisher"] }
}
```

Here `delegation` controls **which roles an owner can assign**. [Delegating a task](agents/delegation) is a separate operation.

## Provision a product

Install the [TypeScript package](sdk/typescript) to get the `heimdall-setup` command. You can use this tool to provision a Go backend too. Run it as a trusted deployment operator. Install the [setup journal schema](https://github.com/techsavvyash/heimdall/blob/sdk/go/v0.6.0/contracts/persistence/setup/0001.sql) in a separate operator database.

Create `plan.json` with your endpoints and ZITADEL organization ID. Use a separate plan for staging.

```json
{
  "productId": "documents",
  "environment": "production",
  "issuer": "https://identity.example.com",
  "organizationId": "123456789012345678",
  "projectName": "Documents",
  "openfgaUrl": "https://permissions.example.com"
}
```

Supply `HEIMDALL_SETUP_DATABASE_URL`, `HEIMDALL_SETUP_ZITADEL_TOKEN` and `HEIMDALL_SETUP_OPENFGA_TOKEN` through your secret manager. Set `HEIMDALL_SETUP_SECRET_DIR` to a private directory owned by the operator with mode `0700`. Preserve it across retries.

```sh
./node_modules/.bin/heimdall-setup plan.json manifest.json > runtime-configs.json
./node_modules/.bin/heimdall-setup --status documents production
```

The output contains one configuration per client in the manifest. Extract the `web` configuration with `jq`.

```sh
jq -e '.web' runtime-configs.json > web.json
```

Pass the contents of `web.json` as the runtime configuration and the original `manifest.json` as the manifest. Use the `clientId` in `web.json` with the redirect URI registered for this client. The CLI saves the client secret separately as `<applicationId>.<clientId>.secret`. Give the backend its own runtime credentials. Keep the setup tokens with the operator.

If setup stops, check `--status` before retrying. Reuse the same plan, manifest and journal. If creation of a store or model is uncertain, verify its ID with the provider before supplying `HEIMDALL_SETUP_RECOVER_STORE_ID` or `HEIMDALL_SETUP_RECOVER_MODEL_ID`. [How to handle an uncertain write](operations/recovery)

## Connect your backend

Use one active key ID and the same protected ring of 32-byte session keys across replicas of this product and environment. Configure the audit destination and [start delivery](operations/audit).

- [TypeScript](sdk/typescript) uses Promises and an abort signal.
- [Go](sdk/go) passes the request context through authentication and authorization.
- [Effect](sdk/effect) provides the SDK through an application layer.

Then [build the sign-in flow](identity/browser), [add your first members](access/workspaces) and [test access](sdk/testing).
