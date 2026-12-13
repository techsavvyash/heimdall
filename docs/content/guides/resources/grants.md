---
title: Grants and revocation
---

Grant the `reviewer` relationship for one expense to a current member of its workspace. The [resource policy](resources/policies) still checks whether that person can approve it. Revoking the relationship removes this route to access.

## Initialize a record

Stage the business record and its initialization intent together. The lookup must be able to identify the staged incarnation. Keep protected access closed until initialization confirms. Configure `authorizeLifecycle` or `AuthorizeLifecycle` to decide which verified principals may initialize or retire that record. Initialization derives the creator from the verified principal. A grant or revoke checks the declared relation's `manage` action, so keep that action evaluable with the facts available to administration.

## TypeScript

```typescript
import {
  HeimdallError, type Principal, type ResourceGrantInput, type ResourceRecoveryInput, type Tenant,
} from "@techsavvyash/heimdall-sdk";

type StagedExpense = Readonly<{ id: string; incarnation: string }>;
type ReviewGrant = Readonly<{
  target: NonNullable<ResourceGrantInput["target"]>;
  expiresAt: number;
  idempotencyKey: string;
}>;

export async function initializeExpense(
  tenant: Tenant, author: Principal, row: StagedExpense,
  idempotencyKey: string, signal: AbortSignal,
) {
  const expense = tenant.resource("expense", row.id);
  if (!expense.initialize) throw new HeimdallError("invalid_argument");
  return expense.initialize(author, { incarnation: row.incarnation, idempotencyKey }, { signal });
}

export async function grantReview(
  tenant: Tenant, manager: Principal, row: StagedExpense, review: ReviewGrant, signal: AbortSignal,
) {
  const expense = tenant.resource("expense", row.id);
  if (!expense.grant) throw new HeimdallError("invalid_argument");
  return expense.grant(manager, {
    ...review,
    incarnation: row.incarnation,
    relation: "reviewer",
  }, { signal });
}

export async function recoverExpenseMutation(
  tenant: Tenant, operator: Principal, input: ResourceRecoveryInput, signal: AbortSignal,
) {
  if (!tenant.recoverResource) throw new HeimdallError("invalid_argument");
  return tenant.recoverResource(operator, input, { signal });
}
```

Record the initialization receipt before issuing a separate reviewer grant. Use the equivalent Go methods on `Resource`.

## Go

```go
package expense

import (
	"context"

	heimdall "github.com/techsavvyash/heimdall/sdk/go"
)

type StagedExpense struct {
	ID, Incarnation string
}

type ReviewGrant struct {
	Target         heimdall.Identity
	ExpiresAt      int64
	IdempotencyKey string
}

func InitializeExpense(
	ctx context.Context, tenant *heimdall.Tenant, author *heimdall.Principal,
	row StagedExpense, idempotencyKey string,
) (heimdall.ResourceMutationStatus, error) {
	return tenant.Resource("expense", row.ID).Initialize(ctx, author, heimdall.ResourceInitializeInput{
		Incarnation:    row.Incarnation,
		IdempotencyKey: idempotencyKey,
	})
}

func GrantReview(
	ctx context.Context, tenant *heimdall.Tenant, manager *heimdall.Principal,
	row StagedExpense, review ReviewGrant,
) (heimdall.ResourceMutationStatus, error) {
	return tenant.Resource("expense", row.ID).Grant(ctx, manager, heimdall.ResourceGrantInput{
		Incarnation:    row.Incarnation,
		Relation:       "reviewer",
		Target:         &review.Target,
		ExpiresAt:      &review.ExpiresAt,
		IdempotencyKey: review.IdempotencyKey,
	})
}

func RecoverExpenseMutation(
	ctx context.Context, tenant *heimdall.Tenant, operator *heimdall.Principal, input heimdall.ResourceRecoveryInput,
) (heimdall.ResourceMutationStatus, error) {
	return tenant.RecoverResource(ctx, operator, input)
}
```

Use a distinct idempotency key for each intended effect. Grant and revoke a user relation with the target's stable issuer and subject. For a declared `workspace_members` relation, omit the target and let the assignment follow the live workspace member userset. Relationship deadlines use absolute Unix milliseconds and are exclusive. A grant stops contributing at the deadline. Direct user privileges bind to a membership generation, so a later rejoin starts without old assignments. Retirement closes access to the incarnation and preserves its tombstone. Reusing the business ID requires a fresh incarnation and initialization.

## Recover a change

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

[Handle an uncertain write](operations/recovery) · [Check a record](resources/checks)
