---
title: Agent credentials
---

An agent has one logical identity and can have several independently revocable credentials. Each **slot** binds one machine account and key to that identity. First [configure the host and service accounts](agents/setup).

## Register an agent

Authenticate the operator through a current direct bound human session. Use
distinct operation IDs for the two approved commands and retain them across
retries. Registration returns the logical subject. Grant any workspace
membership and roles separately using that logical subject and the configured
issuer. Keep workspace administration and machine credential approval separate.

## TypeScript

```typescript
import { HeimdallError, type Heimdall, type Principal } from "@techsavvyash/heimdall-sdk";

export async function registerInvoiceWorker(
  auth: Heimdall, operator: Principal,
  registration: { providerSubject: string; keyId: string; workloadEvidence: unknown },
  ids: { register: string; addCredential: string },
  signal: AbortSignal,
) {
  const agents = auth.agents;
  if (!agents) throw new HeimdallError("unavailable");
  const identity = await agents.register(operator, { operationId: ids.register }, { signal });
  return agents.addCredential(operator, {
    ...registration, agentSubject: identity.agentSubject, operationId: ids.addCredential,
  }, { signal });
}
```

## Go

```go
package ledger

import (
    "context"

    heimdall "github.com/techsavvyash/heimdall/sdk/go"
)

func RegisterInvoiceWorker(
    ctx context.Context, auth *heimdall.Client, operator *heimdall.Principal,
    registerID, addID, providerSubject, keyID string, enrollmentEvidence any,
) (heimdall.AgentStatus, error) {
    agents := auth.Agents()
    if agents == nil {
        return heimdall.AgentStatus{}, heimdall.ErrUnavailable
    }
    agent, err := agents.Register(ctx, operator, heimdall.AgentOperationInput{OperationID: registerID})
    if err != nil {
        return heimdall.AgentStatus{}, err
    }
    return agents.AddCredential(ctx, operator, heimdall.AgentRegistrationInput{
        AgentTargetInput: heimdall.AgentTargetInput{
            AgentOperationInput: heimdall.AgentOperationInput{OperationID: addID},
            AgentSubject: agent.AgentSubject,
        },
        ProviderSubject: providerSubject, KeyID: keyID, WorkloadEvidence: enrollmentEvidence,
    })
}
```

Use the returned credential ID only in the host's verified assignment records.
The registration can be used by independently authorized workspaces; each
execution still belongs to the one workspace specified by the host.

## Rotate or revoke a credential

| Authorized operation | Effect |
| --- | --- |
| `rotateCredential` / `RotateCredential` | Register a new single-key ZITADEL account on the existing logical agent. Keep the previous slot's client, audience, workload, and optional SPIFFE ID. The new slot and old slot cutoff commit together. Issue fresh task credentials for the replacement. |
| `revokeCredential` / `RevokeCredential` | Immediately block the selected slot locally. Sibling slots and the logical agent's memberships stay active. |
| `disable` / `Disable` | Immediately block all slots on the selected logical agent. |
| `status` / `Status` | Read the scoped receipt for the original operation ID using its separate administrative permission. |
| `retryCleanup` / `RetryCleanup` | Reconcile issuer deactivation for a bounded batch attached to the original operation. Requires its own administrative permission. |

A confirmed local cutoff applies to the next protected decision even while
issuer cleanup is pending. Work already authorized before the cutoff may finish.
The provider account is deactivated separately so ZITADEL also stops issuing
for that account. Reusing its old assertion cannot restore access through the
SDK. The machine exchange has no refresh path.

Keep the same operation ID and immutable input when replaying a management
command or a task bind. Replay management commands as the original verified
operator. A different payload under the same ID conflicts. To
recover a bind response, keep the original issued handle and verified assignment.
An assertion challenge is single-use. If issuance consumed the challenge and
the handle was lost, start a new authorized host execution instead of replaying
the assertion or attempting to recover the handle from storage.

Cleanup may be `pending`, `unknown`, or `confirmed`. If a deactivation could
have reached ZITADEL, the SDK records the uncertainty and only reads back
issuer state on subsequent cleanup attempts. Keep the local cutoff active and
resolve an unconfirmed upstream state through your organization-scoped
operator workflow. Never attach a retired provider subject to a new slot.
An actor approved to revoke a slot needs separate authorization to read an
operation or reconcile its provider cleanup.

[Bind a task to this credential](agents/execution)
