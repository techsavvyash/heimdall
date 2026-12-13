---
title: Multiple products
---

You can share ZITADEL, OpenFGA and PostgreSQL across products operated by your team. Each product and environment has a distinct configuration. Within a product, workspaces separate customer access.

## Two products, two customers

Imagine a billing app called Ledger and a help desk called Support. Acme and Northwind use both. Alex signs in with the same ZITADEL account across products.

| Alex’s workspace | Role | Result |
| --- | --- | --- |
| Ledger · Acme | Approver | Can approve Acme invoices. |
| Ledger · Northwind | Viewer | Can read Northwind invoices. |
| Support · Acme | Agent | Can assign Acme tickets. |
| Support · Northwind | No membership | Cannot open the workspace. |

```mermaid
flowchart TD
    U[Alex signs in with ZITADEL] --> L[Ledger project]
    U --> S[Support project]
    L --> LF[Ledger OpenFGA store]
    S --> SF[Support OpenFGA store]
    LF --> LA[Acme approver]
    LF --> LN[Northwind viewer]
    SF --> SA[Acme ticket agent]
    SF --> SN[Northwind denied]
```

## Add the second product

1. Run [product setup](sdk/index) for Ledger and again for Support. Give each a unique product ID, ZITADEL project, client, callback, audience, OpenFGA store and model. Repeat separately for staging.
2. Scope each runtime’s PostgreSQL access, key ring, audit configuration and credentials to its product and environment. Replicas of the same product share the configured session state.
3. Create Acme and Northwind as [workspaces](access/workspaces) independently in each application. Use the returned workspace IDs in business records. A shared company name creates no membership.
4. Grant Alex each role explicitly. An authenticated session in Ledger cannot be presented to Support as a Support session.

## Check isolation

Sign in to both products. Confirm Alex can approve an Acme invoice and receives a denial for Northwind. Remove the Acme ticket role in Support and repeat the Ledger action. The invoice permission stays unchanged.

An [enterprise directory](identity/sso) can enforce separate sign-in rules for each customer. Independently administered directories use separate accounts, even when email addresses match. If different organizations operate the backend services themselves, give them separate trust boundaries and credentials.
