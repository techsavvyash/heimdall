---
title: Write recovery
---

A connection can fail after a membership or role change reaches OpenFGA. Sending the change again under a new operation ID can produce a second, conflicting write. Keep the original idempotency key, operation ID, caller and requested change together.

## Decide what to do next

| Result | Action |
| --- | --- |
| Confirmed or active | Use the recorded outcome. An identical replay returns the existing receipt. |
| Retryable before dispatch | Retry with the same key, authorized actor and payload. |
| Revision conflict | Read the new state. Submit a new change only if the user still intends it. |
| `outcome_unknown` or `recovery_required` | Keep the affected workspace blocked and inspect the original operation. |
| Audit unavailable after dispatch | Treat the outcome as unresolved until the journal and audit agree. |

## Reconcile the original operation

Suppose you promoted a member and the response timed out. Another administrator may still see the old role in a cached view. Keep protected changes and checks subject to the SDK’s workspace gate throughout recovery.

1. Load the original operation, workspace, deployment configuration and model. Confirm which request could have reached the provider.
2. Stop competing writers and drain outstanding requests from every possible writer. A timeout, an expired lease or one successful read cannot establish that the old write has finished.
3. Use an authorized operator and the relevant SDK recovery path to compare the intended state with current provider state. If they disagree, keep the workspace closed while reconciling under the original model.
4. Resume protected work only after recovery is confirmed and audited. Recheck the affected member’s access using a fresh request.

```mermaid
flowchart TD
  A[Write interrupted] --> B{Could it have reached the provider?}
  B -->|No| C[Retry with the original key]
  B -->|Yes or unknown| D[Keep workspace blocked]
  D --> E[Drain writers and outstanding requests]
  E --> F[Reconcile authoritative state]
  F --> G{Outcome confirmed and audited?}
  G -->|Yes| H[Resume and recheck access]
  G -->|No| D
```

## Choose the recovery path

- [Workspace onboarding](access/workspaces#create-a-workspace) exposes the original operation status and a resume action.
- [Workspace roles](access/roles#recover-an-uncertain-change) and [resource grants](resources/grants#recover-a-change) each require the right scope and proof.
- [Outbound calls](agents/outbound#record-outcomes-and-retry-safely) also need the product’s record of the third-party result.
- [Session cleanup](identity/sessions#verify-the-cutoff) can still be pending after a confirmed local revocation. Keep the cutoff in place while you retry provider cleanup.
