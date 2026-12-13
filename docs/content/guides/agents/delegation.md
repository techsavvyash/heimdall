---
title: Delegation
---

Use delegation when the executor acts with another principal’s authority. Use instructions when the executor acts with its own authority at someone else’s request. Both modes restrict the task and record who initiated it. A human or an agent can be a grantor or a recipient. Start with the [three execution modes](agents/index).

## Configure task permissions

Start with [a verified session](identity/sessions) for the same product and environment. Use managed PostgreSQL, the pinned OpenFGA model and durable audit. Stage the membership generation schema in `contracts/persistence/managed/0004.sql` and the delegation schema in `contracts/persistence/delegation/0001.sql` with their runtime grants. Set up [agent authentication](agents/index) when a client serves agents.

- Declare the business permission and any handoff permissions in the manifest. Use managed workspace membership and role administration to enroll each participant and assign the permissions they need. Agent registration gives the logical subject an identity with zero business grants. The grantor, recipient, initiator and executor must satisfy the current membership and role checks for their part of the operation.
- Configure every verified application client in `authority.clients` or `AuthorityOptions.Clients`. Each entry declares allowed principal kinds, execution modes and exact permission ceilings. An allow requires a matching client rule and current OpenFGA authority. A workspace permission and a resource permission use distinct rules. `delegateWith` and `requestWith` name separate workspace permissions on the caller. When configured, `recipientWith` is a workspace permission on the intended recipient or executor.
- Supply a trusted `resolveTask` or `ResolveTask` that loads the approved targets and deadline for the verified assignment. For restricted human executions, supply `verifyHumanWorkload` or `VerifyHumanWorkload` to prove the assignment alongside the caller's bound session. Agent invocations use the host verifier from the agent guide. If a participant needs current enterprise sign-in evidence, supply their own bound session through `participantSession` or `ParticipantSession`.
- Choose a resource profile before binding tasks. With [managed resources](resources/index), configure the product lookup through `resourceManagement` or `ResourceManagement`, place immutable incarnation IDs in task targets, and use the scoped business ID for each resource check. Pass the selected incarnation to that check and to the product's protected transaction. The legacy examples below use the immutable ID as the product's resource key and use `resourceAccess` or `ResourceAccess` for the binding and lifecycle check.

The following policy entries assume `read` is a permission on the `document` resource type. Declare the three `documents.*` permissions shown below as workspace permissions. Include these entries in the complete client registry and retain any separate administration permissions the clients need.

```typescript
import type { ClientPolicy, DelegationLimits } from "@techsavvyash/heimdall-sdk";

export const delegation = { maxDepth: 2, maxLifetimeMs: 600_000 } satisfies DelegationLimits;

export function documentClients(humanClientId: string, agentClientId: string): ClientPolicy[] {
  const permissions = [{
    permission: "read",
    resourceType: "document",
    delegateWith: "documents.delegate",
    requestWith: "documents.request",
    recipientWith: "documents.receive",
  }];
  return [
    { clientId: humanClientId, principals: ["human"], modes: ["independent", "delegated", "instructed"], permissions },
    { clientId: agentClientId, principals: ["agent"], modes: ["independent", "delegated", "instructed"], permissions },
  ];
}
```

Pass the limits in `RuntimeOptions.authority.delegation`. In Go, set `Options.Authority.Delegation` to `&heimdall.DelegationLimits{MaxDepth: 2, MaxLifetimeMS: 600_000}`. The equivalent Go client rules use `Permission`, `ResourceType`, `DelegateWith`, `RequestWith` and `RecipientWith`.

## Choose the source of authority

| Mode | Authority checked | Host assignment |
| --- | --- | --- |
| Independent | The executor's own current permission | Select `independent` and omit the authority reference. Bind the approved task before authenticating it. |
| Delegated | The original grantor's current permission, limited by each grant and the actual executor's eligibility | Select `delegated` and use the confirmed grant ID as the authority reference. |
| Instructed | The executor's own current permission and a distinct initiator's right to request the exact action from this executor | Select `instructed` and use the confirmed instruction ID as the authority reference. |

All four delegation directions use the same create operation. A human can issue a direct grant to a human or an agent from a current bound session. An agent can grant to an agent or a human from a verified independent task that covers the exact targets and has separate delegation permission. A verified delegated task can issue a child grant when every parent permits re-delegation and current rights allow it. The SDK derives the parent from the authenticated task. An instructed task cannot issue a grant or another instruction.

Configure both a positive maximum depth and a finite positive maximum lifetime before enabling delegation. A direct grant counts as one hop. Use absolute Unix milliseconds for grant, instruction and task deadlines. A child must fit inside the issuing task and every ancestor's target set and deadline. Choose a session and task lifetime that covers the intended work.

```mermaid
sequenceDiagram
    participant C as Authorized caller
    participant S as Product backend with Heimdall
    participant H as Trusted execution host
    participant F as OpenFGA and durable storage
    C->>S: Create a grant or authorize one instruction
    S->>F: Check rights and commit the receipt
    S-->>C: Confirmed authority reference
    H->>S: Bind a credential for one approved task
    H->>S: Authenticate with fresh invocation proof
    H->>S: Require the exact workspace or resource action
    S->>F: Check current authority and commit the decision
    S-->>H: Release the protected action when allowed
```

## TypeScript

Authenticate the grantor or initiator before entering these handlers. Generate stable operation IDs and authority IDs on the backend. The host uses the returned `id` to issue a credential for the selected mode, workspace, recipient and task. See [agent authentication](agents/index) for the machine challenge and credential exchange.

```typescript
import {
  HeimdallError,
  type DecisionActor,
  type ExecutionCredential,
  type Heimdall,
  type TaskActor,
} from "@techsavvyash/heimdall-sdk";

export async function delegateRead(
  auth: Heimdall, actor: DecisionActor, recipient: TaskActor,
  workspaceId: string, documentIncarnationId: string, grantId: string,
  operationId: string, expiresAt: number, signal: AbortSignal,
) {
  const grants = auth.tenant(workspaceId).delegations;
  if (!grants) throw new HeimdallError("unavailable");
  return grants.create(actor, {
    grantId, operationId, recipient, expiresAt, allowRedelegation: false,
    targets: [{ permission: "read", resourceType: "document", resourceId: documentIncarnationId }],
  }, { signal });
}

export async function instructRead(
  auth: Heimdall, actor: DecisionActor, executor: TaskActor,
  workspaceId: string, documentIncarnationId: string, instructionId: string,
  operationId: string, expiresAt: number, signal: AbortSignal,
) {
  const instructions = auth.tenant(workspaceId).instructions;
  if (!instructions) throw new HeimdallError("unavailable");
  return instructions.authorize(actor, {
    instructionId, operationId, executor, expiresAt,
    target: { permission: "read", resourceType: "document", resourceId: documentIncarnationId },
  }, { signal });
}

export async function bindTask(
  auth: Heimdall, credential: ExecutionCredential, operationId: string, signal: AbortSignal,
) {
  if (!auth.executions) throw new HeimdallError("unavailable");
  return auth.executions.bind(credential, { operationId }, { signal });
}

export async function requireRead(
  auth: Heimdall, credential: ExecutionCredential,
  workspaceId: string, documentIncarnationId: string, signal: AbortSignal,
) {
  if (!auth.executions) throw new HeimdallError("unavailable");
  const actor = await auth.executions.authenticate(credential, { signal });
  return auth.tenant(workspaceId).resource("document", documentIncarnationId).require(actor, "read", { signal });
}
```

For a workspace action, use a target with only `permission` and call `tenant.require` with that permission. Bind once for the approved assignment. Authenticate each protected invocation with its current workload evidence.

## Effect

The Effect service uses the same runtime options and supplies cancellation from the running program. Its tenant exposes the same delegation and instruction methods.

```typescript
import { Heimdall, HeimdallError } from "@techsavvyash/heimdall-sdk/effect";
import type { ExecutionCredential } from "@techsavvyash/heimdall-sdk";
import * as Effect from "effect/Effect";

export function requireRead(credential: ExecutionCredential, workspaceId: string, documentIncarnationId: string) {
  return Effect.gen(function* () {
    const auth = yield* Heimdall;
    if (!auth.executions) return yield* Effect.fail(new HeimdallError("unavailable"));
    const actor = yield* auth.executions.authenticate(credential);
    const tenant = yield* auth.tenant(workspaceId);
    yield* tenant.resource("document", documentIncarnationId).require(actor, "read");
  });
}
```

## Go

Use the same mode and target selection in your trusted host. The examples accept a task credential already issued for that assignment.

```go
package integration

import (
    "context"

    heimdall "github.com/techsavvyash/heimdall/sdk/go"
)

func DelegateRead(ctx context.Context, auth *heimdall.Client, actor *heimdall.Principal,
    recipient heimdall.HandoffActor, workspaceID, documentIncarnationID, grantID, operationID string,
    expiresAt int64,
) (heimdall.HandoffReceipt, error) {
    grants := auth.Tenant(workspaceID).Delegations()
    if grants == nil {
        return heimdall.HandoffReceipt{}, heimdall.ErrUnavailable
    }
    return grants.Create(ctx, actor, heimdall.CreateDelegationInput{
        GrantID: grantID, OperationID: operationID, Recipient: recipient, ExpiresAt: expiresAt,
        Targets: []heimdall.HandoffTarget{{Permission: "read", ResourceType: "document", ResourceID: documentIncarnationID}},
    })
}

func InstructRead(ctx context.Context, auth *heimdall.Client, actor *heimdall.Principal,
    executor heimdall.HandoffActor, workspaceID, documentIncarnationID, instructionID, operationID string,
    expiresAt int64,
) (heimdall.HandoffReceipt, error) {
    instructions := auth.Tenant(workspaceID).Instructions()
    if instructions == nil {
        return heimdall.HandoffReceipt{}, heimdall.ErrUnavailable
    }
    return instructions.Authorize(ctx, actor, heimdall.AuthorizeInstructionInput{
        InstructionID: instructionID, OperationID: operationID, Executor: executor,
        ExpiresAt: expiresAt,
        Target: heimdall.HandoffTarget{Permission: "read", ResourceType: "document", ResourceID: documentIncarnationID},
    })
}

func BindTask(ctx context.Context, auth *heimdall.Client, credential heimdall.ExecutionCredential,
    operationID string,
) (heimdall.ExecutionReceipt, error) {
    tasks := auth.Executions()
    if tasks == nil {
        return heimdall.ExecutionReceipt{}, heimdall.ErrUnavailable
    }
    return tasks.Bind(ctx, credential, heimdall.BindExecutionInput{OperationID: operationID})
}

func RequireRead(ctx context.Context, auth *heimdall.Client, credential heimdall.ExecutionCredential,
    workspaceID, documentIncarnationID string,
) error {
    tasks := auth.Executions()
    if tasks == nil {
        return heimdall.ErrUnavailable
    }
    actor, err := tasks.Authenticate(ctx, credential)
    if err != nil {
        return err
    }
    return auth.Tenant(workspaceID).Resource("document", documentIncarnationID).Require(ctx, actor, "read")
}
```

## Isolate concurrent tasks and handle changes

Give each task a separate execution ID and sender-bound credential. A read task and a delete task running on the same agent should have separate verified assignments, even when the agent or client is shared. Keep each credential with its isolated workload or a trusted mediator that holds it exclusively. Route parameters may select a resource. The authenticated host proves the task, mode, workspace and authority reference. Keep independent credentials out of restricted tasks and refuse failed delegated or instructed requests in their original mode.

Use `restrict` or `Restrict` to reduce a grant's targets or deadline, or to remove re-delegation. Use `revoke` or `Revoke` to stop a grant and its descendants. Pass the grant ID, its `expectedRevision` or `ExpectedRevision`, and a stable operation ID. Keep each confirmed receipt in your product workflow. If the SDK reports a revision conflict, check the latest confirmed revision before submitting a new change. Use the same operation ID and payload to recover an uncertain write.

A previously authenticated principal is refused when any grant in its lineage changes revision. Authenticate again with current workload proof to use the narrower authority if the remaining target is allowed. A revoked ancestor, expired task, removed membership or revoked issuing agent credential prevents subsequent use. A queued instruction is rechecked when it runs. Extend scope or time through a new authorized grant and task.
