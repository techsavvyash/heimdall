---
title: Task execution
---

Give a task its own execution ID and a credential isolated from the agent’s other tasks. Start with the [registered credential](agents/credentials). Your backend resolves the approved task, its allowed actions, resource IDs, workspace and deadline.

## Issue and bind one execution

The product owns the signer. Sign the challenge with RS256 and the enrolled key
ID in the `kid` header. Set `iss` and `sub` to the ZITADEL machine subject.
Set the sole `aud` to the challenge's ZITADEL issuer and `jti` to its
`assertionId` or `AssertionID`. Use integer Unix seconds for `iat` and
`exp`, with an expiry no more than 60 seconds after issuance. Forward the
signed assertion to the SDK with the original opaque flow and verified
workload evidence. The product signer never sends its private key.

The SDK exchanges the assertion directly with ZITADEL and verifies the
returned JWT and its live introspection status for the configured project
audience. It returns an opaque application handle. Keep the handle in the
isolated workload or its trusted mediator. Pass it with current invocation
evidence to the task APIs. Never log the challenge, assertion, handle,
sender binding or raw OAuth tokens.

```mermaid
sequenceDiagram
    participant H as Trusted host and signer
    participant S as Product backend with Heimdall
    participant Z as ZITADEL
    participant D as PostgreSQL and audit
    participant F as OpenFGA
    H->>S: Begin with authenticated workload evidence
    S->>D: Store one execution challenge
    S-->>H: Flow and assertion ID
    H->>S: Signed assertion and invocation evidence
    S->>Z: Exchange assertion and introspect access
    S->>D: Store bound handle digest
    S-->>H: Opaque execution handle
    H->>S: Bind the approved task and authenticate
    S->>D: Commit the task binding
    H->>S: Request the protected action
    S->>F: Check current permission
    S->>D: Commit the authorization decision
    S-->>H: Release the protected result
```

## TypeScript

The first handler issues a handle for one host-issued execution. Preserve the
handle if the later task binding response is uncertain.

```typescript
import { HeimdallError, type Heimdall, type ExecutionCredential } from "@techsavvyash/heimdall-sdk";

export async function issueInvoiceWorker(
  auth: Heimdall,
  workloadEvidence: unknown,
  sign: (issuer: string, assertionId: string, signal: AbortSignal) => Promise<string>,
  signal: AbortSignal,
) {
  if (!auth.agents) throw new HeimdallError("unavailable");
  const { issuer, assertionId, flow } = await auth.agents.begin({ workloadEvidence }, { signal });
  const assertion = await sign(issuer, assertionId, signal);
  return auth.agents.issue({ flow, assertion, workloadEvidence }, { signal });
}

export async function bindInvoiceTask(
  auth: Heimdall, credential: ExecutionCredential, operationId: string, signal: AbortSignal,
) {
  if (!auth.executions) throw new HeimdallError("unavailable");
  return auth.executions.bind(credential, { operationId }, { signal });
}

export async function requireInvoiceRead(
  auth: Heimdall, handle: string, currentWorkloadEvidence: unknown,
  workspaceId: string, signal: AbortSignal,
) {
  if (!auth.executions) throw new HeimdallError("unavailable");
  const actor = await auth.executions.authenticate({
    kind: "agent", handle, workloadEvidence: currentWorkloadEvidence,
  }, { signal });
  await auth.tenant(workspaceId).require(actor, "invoice.read", { signal });
}
```

To bind, pass `{ kind: "agent", handle: issued.handle, workloadEvidence }` with
the host's verified invocation evidence. Run subsequent protected requests
through `executions.authenticate` with fresh transport evidence. The Effect
service exposes the same `agents` and `executions` methods with cancellation
from the running Effect.

## Go

```go
package ledger

import (
    "context"

    heimdall "github.com/techsavvyash/heimdall/sdk/go"
)

func IssueInvoiceWorker(
    ctx context.Context, auth *heimdall.Client, evidence any,
    sign func(context.Context, string, string) (string, error),
) (heimdall.IssuedAgentCredential, error) {
    agents := auth.Agents()
    if agents == nil {
        return heimdall.IssuedAgentCredential{}, heimdall.ErrUnavailable
    }
    challenge, err := agents.Begin(ctx, heimdall.AgentBeginInput{WorkloadEvidence: evidence})
    if err != nil {
        return heimdall.IssuedAgentCredential{}, err
    }
    assertion, err := sign(ctx, challenge.Issuer, challenge.AssertionID)
    if err != nil {
        return heimdall.IssuedAgentCredential{}, err
    }
    return agents.Issue(ctx, heimdall.AgentIssueInput{
        Flow: challenge.Flow, Assertion: assertion, WorkloadEvidence: evidence,
    })
}

func BindInvoiceTask(
    ctx context.Context, auth *heimdall.Client, credential heimdall.ExecutionCredential, operationID string,
) (heimdall.ExecutionReceipt, error) {
    tasks := auth.Executions()
    if tasks == nil {
        return heimdall.ExecutionReceipt{}, heimdall.ErrUnavailable
    }
    return tasks.Bind(ctx, credential, heimdall.BindExecutionInput{OperationID: operationID})
}

func RequireInvoiceRead(
    ctx context.Context, auth *heimdall.Client, handle string, evidence any, workspaceID string,
) error {
    tasks := auth.Executions()
    if tasks == nil {
        return heimdall.ErrUnavailable
    }
    actor, err := tasks.Authenticate(ctx, heimdall.ExecutionCredential{
        Kind: "agent", Handle: handle, WorkloadEvidence: evidence,
    })
    if err != nil {
        return err
    }
    return auth.Tenant(workspaceID).Require(ctx, actor, "invoice.read")
}
```

Pass `heimdall.ExecutionCredential{Kind: "agent", Handle: issued.Handle,
WorkloadEvidence: evidence}` to `BindInvoiceTask`. Once authorization succeeds,
read the invoice within the same workspace and apply the product's own resource
and transaction checks. The SDK rechecks current verification, workspace and
membership state, client ceilings, task limits, and live authorization before
releasing protected decisions.

## Handle a retry

Keep the original issued handle and verified assignment if the bind response is lost. If the assertion challenge was consumed and the handle itself was lost, start a fresh authorized execution. Keep each task’s credential isolated, including when a single assistant runs several tasks concurrently.

[Delegate a task](agents/delegation) · [Guard an external call](agents/outbound)
