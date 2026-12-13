---
title: Operations
---

Heimdall runs inside the application. Operate the identity provider, authorization service and databases alongside it. You can [run a local stack](demo) or [deploy the services with Helm](operations/helm).

## Plan the deployment

| Service | What to isolate |
| --- | --- |
| ZITADEL and Login UI | A project and registered clients per product and environment. Keep the issuer origin stable. |
| OpenFGA | A separate store and pinned model for each product and environment. |
| PostgreSQL | Dedicated databases and credentials for ZITADEL, OpenFGA and application storage. They may share a PostgreSQL server. |
| Product backend | Runtime secrets, policy configuration, enrollment, protected operations and background jobs. |

## Prepare the application database

Use a writable primary and a dedicated migration role. The SDK does not create tables on startup. Apply the SQL and grants that match the version of the SDK you have installed. Keep migration credentials out of the serving process.

1. Begin with the [PostgreSQL setup instructions](https://github.com/techsavvyash/heimdall/blob/sdk/go/v0.6.0/contracts/persistence/README.md). For a new database, initialize the session and managed schemas, then complete the audit, capacity and retention upgrades to the ready managed-v5 baseline.
2. Follow the [protocol 6 staging and activation order](https://github.com/techsavvyash/heimdall/blob/sdk/go/v0.6.0/contracts/persistence/v06/README.md). If you serve an existing application, [plan the upgrade](operations/upgrade) before changing the database.
3. Install [the feature schemas](https://github.com/techsavvyash/heimdall/tree/sdk/go/v0.6.0/contracts/persistence) for session bindings, sign-in and your chosen features. Give each runtime only its required grants. Configure the session keys, audit capacity and delivery destinations.
4. [Configure the product](sdk/index) and run the SDK under the serving role. Confirm readiness, a successful sign-in, one allowed action and one denied action. Check the audit records for both.

## Keep the service healthy

- [Audit and SIEM](operations/audit) covers delivery, retry and capacity planning.
- [Write recovery](operations/recovery) explains when to retry and when to keep a workspace closed.
- [Upgrade to v0.6](operations/upgrade) covers backups, compatibility and rollback.
- [Release notes](operations/releases) lists the current capabilities and limitations.
