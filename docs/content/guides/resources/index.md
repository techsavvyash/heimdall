---
title: Resource access
---

A workspace role can let someone review expenses. A resource check decides whether they can approve **this expense**. Use it when access depends on the record, its relationships or facts supplied by your product.

## How the check works

An expense must have a reviewer, the amount must fit that reviewer’s limit, and the creator cannot approve their own expense. The product supplies the amount and the reviewer’s limit. Heimdall evaluates the rules and records the decision.

1. [Define a resource policy](resources/policies) with actions, relationships and trusted attributes.
2. [Initialize the record and grant access](resources/grants). A grant applies to one version of the resource’s identity, called its **incarnation**. Recreating a deleted record with the same business ID must give it a new incarnation.
3. [Check a specific record](resources/checks) before the write. Compare the record version again when committing the change.
4. [List accessible records](resources/discovery) without exposing other rows.

Your product decides what consumes a use. Reading a permission, listing a record or passing a check never spends a use.

## Configure managed resources

Start with [a verified session](identity/sessions), registered clients, managed PostgreSQL, a pinned OpenFGA model and durable audit. Use the same product and environment for all five.

1. Complete the managed membership generation upgrade in `contracts/persistence/managed/README.md`. Install the resource schema and runtime grants in `contracts/persistence/resources/README.md`. If the deployment enables runtime workspace role policy, install and initialize the separate role policy schema described in `contracts/persistence/rolepolicy/README.md`.
2. Publish the model compiled from the product manifest and pin the model in the deployment configuration. Run schema changes with deployment credentials while incompatible readers and writers are drained. Give the serving role only its documented grants.
3. Enable `resourceManagement` in TypeScript or `Options.ResourceManagement` in Go. Supply a lookup that selects the business record by workspace, type and business ID and returns its current immutable incarnation. Return `null` in TypeScript or an empty string in Go for an absent record. Report a dependency failure as an error.
4. Declare exact resource permissions in each relevant client rule, including the resource type. Configure `resources.list` in the client administration controls for discovery. Grant mutation clients their specific `resource.initialize`, `resource.grant`, `resource.revoke`, `resource.retire`, or `resource.recover` controls as applicable. The client ceiling and current workspace and resource policy all apply.

Use a checkout of the [matching SDK release](https://github.com/techsavvyash/heimdall/tree/sdk/go/v0.6.0). From `sdk/go`, target the application database with `HEIMDALL_MIGRATION_DATABASE_URL`. Only pass `--writers-drained` after stopping incompatible writers and draining their work.

```sh
go run ./cmd/heimdall-migrate --initialize-resources-schema --writers-drained --sql ../../contracts/persistence/resources/0001.sql
go run ./cmd/heimdall-migrate --status resources
```

The legacy profile uses `resourceAccess` or `ResourceAccess` for a product-owned binding and the manifest's OpenFGA permission checks. Choose one profile per client instance. Managed resource administration, typed resource policy and discovery conditions use the managed profile.
