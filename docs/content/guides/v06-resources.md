---
title: Manage resource relationships and policies in the v0.6 prerelease
---

This guide applies to the unreleased v0.6 branch. Use it to rehearse a backend integration with managed resources and typed policies.

## Prepare the product backend

Start with [[guides/v06-identity|bound identity]], registered clients, managed PostgreSQL, a pinned OpenFGA model and durable audit. Use the same product and environment for all five.

1. Complete the managed membership generation upgrade in `contracts/persistence/managed/README.md`. Install the resource schema and runtime grants in `contracts/persistence/resources/README.md`. If the deployment enables runtime workspace role policy, install and initialize the separate role policy schema described in `contracts/persistence/rolepolicy/README.md`.
2. Publish the model compiled from the product manifest and pin the model in the deployment configuration. Run schema changes with deployment credentials while incompatible readers and writers are drained. Give the serving role only its documented grants.
3. Enable `resourceManagement` in TypeScript or `Options.ResourceManagement` in Go. Supply a lookup that selects the business record by workspace, type and business ID and returns its current immutable incarnation. Return `null` in TypeScript or an empty string in Go for an absent record. Report a dependency failure as an error.
4. Declare exact resource permissions in each relevant client rule, including the resource type. Configure `resources.list` in the client administration controls for discovery. Grant mutation clients their specific `resource.initialize`, `resource.grant`, `resource.revoke`, `resource.retire`, or `resource.recover` controls as applicable. The client ceiling and current workspace and resource policy all apply.

From `sdk/go`, target the application database with `HEIMDALL_MIGRATION_DATABASE_URL`.

```sh
go run ./cmd/heimdall-migrate --initialize-resources-schema --writers-drained --sql ../../contracts/persistence/resources/0001.sql
go run ./cmd/heimdall-migrate --status resources
```

The legacy profile uses `resourceAccess` or `ResourceAccess` for a product-owned binding and the manifest's OpenFGA permission checks. Choose one profile per client instance. Managed resource administration, typed resource policy and discovery conditions use the managed profile.

## Declare the graph and choose a policy

An expense application can grant a temporary reviewer assignment to a workspace member. A reviewer can approve an assigned expense within their personal spending limit. The expense's creator remains excluded. The product separately decides who may share expenses.

Merge this resource definition into the product manifest. Include `expense.review` and `expense.share` in the workspace permission catalog and grant them through appropriate workspace roles.

```json
{
  "resources": {
    "expense": {
      "relations": {
        "creator": { "kind": "user", "manage": "manage" },
        "reviewer": { "kind": "user", "manage": "manage" }
      },
      "permissions": {
        "approve": [["workspace:expense.review", "relation:reviewer"]],
        "manage": [["workspace:expense.share"]]
      }
    }
  }
}
```

Register `expense: "creator"` in `creatorRelations` or `CreatorRelations`. The manifest defines the actions, relation names and graph mappings. A typed policy replaces the manifest expressions for its resource type. Supply an expression for every declared action when configuring that type. A type without a typed policy uses its manifest expressions.

### Author a typed policy

Save this policy as `expense-policy.yaml`. The backend supplies the expense amount from its current record and resolves the actual actor's limit from a trusted source. Use integer minor currency units consistently across both values.

```yaml
schemaVersion: 1
attributes:
  resource.amount:
    type: integer
    source: perCall
  actor.approvalLimit:
    type: integer
    source: resolver
permissions:
  approve:
    allOf:
      - workspace: { name: expense.review, subject: authority }
      - relation: { name: reviewer, subject: authority }
      - not:
          relation: { name: creator, subject: actor }
      - lessThanOrEqual:
          - attribute: resource.amount
          - attribute: actor.approvalLimit
  manage:
    workspace: { name: expense.share, subject: actor }
```

YAML and JSON use the same expression structure. Load YAML with TypeScript `parsePolicyYAML` or Go `policy.ParseYAML`. Load JSON with `parsePolicyJSON` or `policy.ParseJSON`. Supply declarations from the actual manifest in each case. For example, the YAML exclusion in JSON is `{"not":{"relation":{"name":"creator","subject":"actor"}}}`. Export `compiled.canonicalJSON` or `compiled.CanonicalJSON()` when another service needs the same policy artifact.

The native TypeScript builders produce that same policy.

```typescript
import {
  actor, allOf, compilePolicy, lessThanOrEqual, not, relation, resource, workspace,
} from "@techsavvyash/heimdall-sdk";

const declarations = {
  actions: ["approve", "manage"],
  workspacePermissions: ["expense.review", "expense.share"],
  relations: ["creator", "reviewer"],
};

const expensePolicy = compilePolicy({
  schemaVersion: 1,
  attributes: {
    "resource.amount": { type: "integer", source: "perCall" },
    "actor.approvalLimit": { type: "integer", source: "resolver" },
  },
  permissions: {
    approve: allOf(
      workspace({ name: "expense.review", subject: "authority" }),
      relation({ name: "reviewer", subject: "authority" }),
      not(relation({ name: "creator", subject: "actor" })),
      lessThanOrEqual(resource.integer("amount"), actor.integer("approvalLimit")),
    ),
    manage: workspace({ name: "expense.share", subject: "actor" }),
  },
}, declarations);
```

The equivalent Go builders live in `github.com/techsavvyash/heimdall/sdk/go/policy`. Use the same declarations for `policy.Compile`, `policy.ParseYAML` and `policy.ParseJSON`.

```go
expensePolicy, err := policy.Compile(policy.Document{
    SchemaVersion: 1,
    Attributes: map[string]policy.AttributeDeclaration{
        "resource.amount":     {Type: policy.ScalarType(policy.Integer), Source: policy.PerCall},
        "actor.approvalLimit": {Type: policy.ScalarType(policy.Integer), Source: policy.Resolver},
    },
    Permissions: map[string]policy.Expression{
        "approve": policy.AllOf(
            policy.Workspace("expense.review", policy.Authority),
            policy.Relation("reviewer", policy.Authority),
            policy.Not(policy.Relation("creator", policy.Actor)),
            policy.LessThanOrEqual(
                policy.ResourceAttributes.Integer("amount"),
                policy.ActorAttributes.Integer("approvalLimit"),
            ),
        ),
        "manage": policy.Workspace("expense.share", policy.Actor),
    },
}, policy.Declarations{
    Actions:              []string{"approve", "manage"},
    WorkspacePermissions: []string{"expense.review", "expense.share"},
    Relations:            []string{"creator", "reviewer"},
})
if err != nil {
    return err
}
```

Register the compiled policy as `resourcePolicies.expense.policy` in TypeScript or the `Policy` field of `Options.ResourcePolicies["expense"]` in Go. Register the limit lookup under `resolvers["actor.approvalLimit"]` or `Resolvers["actor.approvalLimit"]`. A resolver gets the verified subject, scoped resource identifiers, a trusted time sample and cancellation. Return `{ value }` in TypeScript or `policy.Observation{Value: value}` in Go. If the declaration includes `maxAge`, include the authoritative observation time using `observedAtMillis` or `ObservedAt`.

For independent and instructed execution, the executor supplies their own authority. For delegated execution, `authority` is the root grantor. `actor` always identifies the executor. Creator exclusions apply to that actor even when the approving authority comes from a different person. A positive creator privilege follows the membership lifetime of the original grant. Missing required facts, stale observations and failed lookups fail the check, including under negation. Use registered resolvers for facts required during task binding and target admission. The per-call examples below use a bound session or managed discovery.

## Check the current expense

Load the expense from trusted storage by workspace and business ID. Carry its incarnation and application revision into the write so the product can check that both still match. The SDK verifies the authorization decision and commits its audit before allowing protected work. The product owns validation, persistence, and any usage accounting.

```mermaid
flowchart TD
    A[Verified actor and scoped business ID] --> B[Verified client ceiling and workspace gate]
    B --> C[Current immutable incarnation]
    C --> D[Live membership, relationships and trusted facts]
    D --> E[Evaluate pinned policy]
    E --> F[Commit decision audit]
    F --> G[Product checks versions and commits business change]
```

### TypeScript Promise

```typescript
const row = await expenses.load(workspaceId, expenseId, signal);
await auth.tenant(workspaceId).resource("expense", row.id).require(principal, "approve", {
  signal,
  incarnation: row.incarnation,
  attributes: { "resource.amount": row.amountMinor },
});
await expenses.approveIfCurrent(workspaceId, row.id, row.incarnation, row.version, signal);
```

### TypeScript Effect

Use the same runtime options. The Effect service supplies cancellation from the current program.

```typescript
import { Heimdall } from "@techsavvyash/heimdall-sdk/effect";
import * as Effect from "effect/Effect";

const authorize = Effect.gen(function* () {
  const auth = yield* Heimdall;
  const tenant = yield* auth.tenant(workspaceId);
  yield* tenant.resource("expense", row.id).require(principal, "approve", {
    incarnation: row.incarnation,
    attributes: { "resource.amount": row.amountMinor },
  });
});
```

### Go

```go
expense := auth.Tenant(workspaceID).Resource("expense", row.ID)
if err := expense.RequireAt(ctx, principal, "approve", row.Incarnation, heimdall.Attributes{
    "resource.amount": row.AmountMinor,
}); err != nil {
    return err
}
return expenses.ApproveIfCurrent(ctx, workspaceID, row.ID, row.Incarnation, row.Version)
```

Use `can` in TypeScript or `CanAt` in Go when you need the evaluated allow or deny. Go also offers `RequireWithAttributes` and `CanWithAttributes` when the product has no explicit incarnation assertion to supply. At 10,000 minor units, a reviewer with a limit of 10,000 passes the inclusive comparison. At 10,001, the same reviewer fails it. Reauthorize with current facts if the record or an applicable limit changes before commit.

## Discover readable or actionable records

The product supplies a scoped candidate source and stable query key. The SDK verifies each candidate against current policy. For managed discovery, use `conditions` or `Conditions` to supply facts for the exact incarnation selected by the SDK. The callback receives the verified viewer and scoped record. Its values go through the same audited decision as a direct check. A callback error fails the page and an incarnation mismatch denies that item. A sparse page can have a continuation.

```typescript
const approvals = auth.tenant(workspaceId).createResourceDiscovery("expense", "approve", {
  source: expenseCandidates,
  queryKey: "pending-expenses-v1",
  activeKeyId: cursorKeyId,
  keys: cursorKeys,
  async conditions(record, _viewer, operation) {
    const row = await expenses.loadAt(
      record.workspaceId, record.id, record.incarnation, operation,
    );
    return {
      incarnation: row.incarnation,
      attributes: { "resource.amount": row.amountMinor },
    };
  },
});
const page = await approvals.list(principal, { signal, limit: 20, cursor });
```

Use the same discovery options with the Effect tenant. In Go, set `ResourceDiscoveryOptions.Conditions` to a `func(context.Context, heimdall.ResourceDiscoveryRecord, *heimdall.Principal) (heimdall.ResourceConditions, error)`. Return `ResourceConditions{Incarnation: row.Incarnation, Attributes: heimdall.Attributes{"resource.amount": row.AmountMinor}}` from the scoped load. Call `tenant.NewResourceDiscovery("expense", "approve", options)` and then `List` with the verified viewer.

## Manage relationships and recover safely

Stage the business record and its initialization intent together. The lookup must be able to identify the staged incarnation. Keep protected access closed until initialization confirms. Configure `authorizeLifecycle` or `AuthorizeLifecycle` to decide which verified principals may initialize or retire that record. Initialization derives the creator from the verified principal. A grant or revoke checks the declared relation's `manage` action, so keep that action evaluable with the facts available to administration.

```typescript
import { HeimdallError } from "@techsavvyash/heimdall-sdk";

const expense = auth.tenant(workspaceId).resource("expense", expenseId);
if (!expense.initialize || !expense.grant) throw new HeimdallError("unavailable");

await expense.initialize(author, { incarnation, idempotencyKey: initializationKey }, { signal });
await expense.grant(manager, {
  incarnation,
  relation: "reviewer",
  target: reviewerIdentity, // verified issuer and subject from the product directory
  expiresAt: reviewDeadlineMillis,
  idempotencyKey: grantKey,
}, { signal });
```

The corresponding Go methods are `Initialize`, `Grant`, `Revoke` and `Retire` on `Resource`. Use a distinct idempotency key for each intended effect. Grant and revoke a user relation with the target's stable issuer and subject. For a declared `workspace_members` relation, omit the target and let the assignment follow the live workspace member userset. Relationship deadlines use absolute Unix milliseconds and are exclusive. A grant stops contributing at the deadline. Direct user privileges bind to a membership generation, so a later rejoin starts without old assignments. Retirement closes access to the incarnation and preserves its tombstone. Reusing the business ID requires a fresh incarnation and initialization.

```mermaid
flowchart LR
    A[Authorized mutation] --> B[Durable intent closes workspace gate]
    B --> C[Graph write and authoritative readback]
    C -->|Confirmed| D[Durable completion audit]
    D --> E[Commit receipt and reopen safely]
    C -->|Outcome uncertain| F[Workspace stays gated]
    F --> P[Authorize the verified recovery operator]
    P --> G[Operator proves writer quiescence]
    G --> H[Verify matching graph state under original pin]
    H -->|Matches| D
    H -->|Mismatch| F
```

Keep the returned operation reference. A confirmed replay of the same key and payload returns the original receipt. If the SDK reports `outcome_unknown`, preserve its operation ID. An audit failure after dispatch can also leave the gate closed. An unresolved operation blocks protected checks, discovery and competing changes in that workspace.

Configure both `authorizeRecovery` and `verifyQuiescence` in TypeScript or `AuthorizeRecovery` and `VerifyQuiescence` in Go. Omit both to disable resource recovery. The verified operator needs an eligible client with the `resource.recover` administration permission and live membership. The separate product authorization receives the actor, workspace and operation ID inside the audited decision. It must authorize the operator before the SDK looks up the operation or checks the proof. The workspace can stay gated during this maintenance check.

After prior writers and requests have drained, the operator calls `tenant.recoverResource(operator, { operationId, proof }, { signal })` or `Tenant.RecoverResource` with `ResourceRecoveryInput`. The quiescence callback verifies deployment evidence for the recorded operation and graph pin. Recovery checks authoritative graph state and commits an audit before reopening. A matching read alone leaves the gate closed. If the graph state differs, reconcile it under deployment controls before retrying recovery.

A model or policy revision can reuse initialized resources when its store, resource graph type, relation assignments and kinds, and creator mapping stay compatible. Resolve outstanding operations under their original model and policy before changing the pin. Coordinate a closed-scope migration for layout changes, then verify access with the new binding before serving requests.
