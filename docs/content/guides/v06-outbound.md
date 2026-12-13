---
title: Guard outbound operations in the v0.6 prerelease
---

Use this guide with the v0.6 development branch. The example posts a specific report revision to a connected channel. Heimdall authorizes the attempt and records the decision. Your product holds the integration credential, sends the request and records what the provider did.

## Prepare the backend

1. Set up [[guides/v06-identity|bound identity]] and managed PostgreSQL for the same product and environment. Use the pinned OpenFGA model and durable audit storage. Authenticate the caller through the bound identity or execution API and select the workspace in trusted backend code.
2. Configure the application client registry through `clientPolicies` in TypeScript or `Options.ClientPolicies` in Go for direct human sessions. For task executions, use `authority.clients` or `AuthorityOptions.Clients` and follow [[guides/v06-delegation|execution binding]]. The guard requires bound identity, managed workspace storage and a client registry. An unsupported configuration produces `invalid_argument` before any resolver or connector runs.
3. Declare `report.send` as a workspace permission. This example also uses the resource permissions `export` on reports, `use` on connections and `post` on channels. Configure `resourceManagement` or `ResourceManagement` and the managed resource storage in `contracts/persistence/resources/README.md`. Supply a trusted lookup for current workspace ownership and immutable incarnations. Give each client matching permission ceilings and grant the required OpenFGA rights.
4. Register the guard in backend code. Keep provider credentials behind the product connector and isolate the connector from untrusted workers. Route workers through the guarded backend entry point. Restrict outbound network access and keep independent credentials out of restricted tasks.

The resolver maps the request's report and channel to trusted local records. Return the report incarnation, the local connection ID and generation, the provider account and destination, a lowercase SHA-256 digest of the exact content, and JSON-compatible delivery data. Resolve all records in the selected workspace. The example carries the connection and channel incarnations in the delivery so the required checks use those exact records. Use the same account, destination and content in the connector. If a binding changes, authorize the new effect before sending it.

```mermaid
sequenceDiagram
    participant A as Product handler
    participant H as Heimdall guard
    participant R as Trusted product records
    participant C as Product connector
    participant P as External provider
    A->>H: Verified actor, business input and operation key
    H->>H: Check client, workspace and named action
    H->>R: Resolve the pinned report and connection
    H->>H: Check all prerequisites and effect evidence
    H->>R: Resolve again and verify the same effect
    H->>H: Persist the audited authorization outcome
    alt Authorization confirmed
        H->>C: Dispatch approved delivery and operation ID
        C->>P: Use the bound account and destination
        P-->>C: Provider outcome
        C-->>A: Product delivery result
    else Refused or unavailable
        H-->>A: Typed authorization failure
    end
```

## TypeScript Promise API

The product implements the ports below. For an interactive route, the guard requires a verified authentication time within five minutes. For a worker route, the product verifies its approved execution against the exact effect, and the approval callback also requires execution evidence. Register each route's profile in trusted code.

```typescript
import type {
  DecisionActor, GuardEvidence, GuardResolution, GuardResource,
  GuardScope, Operation, Tenant,
} from "@techsavvyash/heimdall-sdk";

export type PostInput = { reportId: string; channel: string };
export type Delivery = {
  body: string;
  revision: string;
  connection: GuardResource;
  channel: GuardResource;
};
export type Receipt = {
  status: "accepted" | "refused";
  providerReference: string;
};

type ReportPorts = {
  resolvePost(input: PostInput, scope: GuardScope, signal: AbortSignal):
    Promise<GuardResolution<Delivery>>;
  verifyApproval(evidence: GuardEvidence, signal: AbortSignal): Promise<boolean>;
  verifyTaskBinding(evidence: GuardEvidence, signal: AbortSignal): Promise<boolean>;
  post(resolved: GuardResolution<Delivery>, evidence: GuardEvidence, signal: AbortSignal):
    Promise<Receipt>;
};

export function reportOperation(
  ports: ReportPorts, profile: "session" | "worker",
): Operation<PostInput, Delivery, Receipt> {
  return {
    action: "report.send",
    resolve: (input, scope, signal) => ports.resolvePost(input, scope, signal),
    requireAll: ({ effect, delivery }) => [
      { permission: "export", resource: effect.resource },
      { permission: "use", resource: delivery.connection },
      { permission: "post", resource: delivery.channel },
    ],
    approval: (evidence, signal) =>
      profile === "worker" && !evidence.identity.executionId
        ? false
        : ports.verifyApproval(evidence, signal),
    ...(profile === "session"
      ? { recentAuthMaxAgeMs: 300_000 }
      : { taskBinding: (evidence, signal) => ports.verifyTaskBinding(evidence, signal) }),
    execute: (resolved, evidence, signal) => ports.post(resolved, evidence, signal),
  };
}

export function installSessionPost(tenant: Tenant, ports: ReportPorts) {
  return tenant.guard(reportOperation(ports, "session"));
}

export function postReport(
  send: ReturnType<typeof installSessionPost>, actor: DecisionActor,
  input: PostInput, operationKey: string, signal: AbortSignal,
) {
  return send(actor, input, { operationKey, signal });
}
```

Bind the product approval to the workspace, action, exact effect and authorized participant. Use `effectDigest` to identify the resolved effect and `decisionDigest` when the approval also depends on the checked facts. The worker binding checks the verified `executionId`, mode, participants and approved destination and content. Use current approval and assignment records. The guard can run these checks twice during one attempt. Keep them read-only and handle any approval consumption in the product workflow.

## TypeScript Effect API

Use the same operation definition and runtime options. Provide `Heimdall.layer` around the backend lifetime. Build the guarded callable in that scope and run it with the authenticated actor.

```typescript
import { Heimdall, type DecisionActor } from "@techsavvyash/heimdall-sdk/effect";
import * as Effect from "effect/Effect";
import { reportOperation, type PostInput } from "./report-operation.js";

export function postFromWorker(
  actor: DecisionActor, workspaceId: string, input: PostInput,
  ports: Parameters<typeof reportOperation>[0], operationKey: string,
) {
  return Effect.gen(function* () {
    const sdk = yield* Heimdall;
    const tenant = yield* sdk.tenant(workspaceId);
    const send = tenant.guard(reportOperation(ports, "worker"));
    return yield* send(actor, input, { operationKey });
  });
}
```

Running the returned Effect performs the checks and dispatch. Pass the HTTP request signal when running the program or in the guard request. Interruption signals the work and waits for finalization. A dispatched connector can still report an unknown outcome.

## Go API

Supply the same product resolver and connector. This example registers the interactive profile. For a worker registration, use `TaskBinding` with the trusted assignment verifier, require an execution ID in `Approval`, and leave `RecentAuthMaxAge` at zero. Check recent human authentication when issuing the worker approval if your product requires it.

```go
package integration

import (
    "context"
    "time"

    heimdall "github.com/techsavvyash/heimdall/sdk/go"
)

type PostInput struct { ReportID, Channel string }
type Delivery struct {
    Body, Revision string
    Connection, Channel heimdall.GuardResource
}
type Receipt struct { Status, ProviderReference string }

type ReportPorts interface {
    ResolvePost(context.Context, PostInput, heimdall.GuardScope) (heimdall.GuardResolution[Delivery], error)
    VerifyApproval(context.Context, heimdall.GuardEvidence) (bool, error)
    Post(context.Context, heimdall.GuardResolution[Delivery], heimdall.GuardEvidence) (Receipt, error)
}

func InstallSessionPost(tenant *heimdall.Tenant, ports ReportPorts) heimdall.GuardedOperation[PostInput, Receipt] {
    return heimdall.Guard(tenant, heimdall.Operation[PostInput, Delivery, Receipt]{
        Action: "report.send",
        Resolve: ports.ResolvePost,
        RequireAll: func(resolved heimdall.GuardResolution[Delivery]) []heimdall.Check {
            return []heimdall.Check{
                {Permission: "export", Resource: &resolved.Effect.Resource},
                {Permission: "use", Resource: &resolved.Delivery.Connection},
                {Permission: "post", Resource: &resolved.Delivery.Channel},
            }
        },
        RecentAuthMaxAge: 5 * time.Minute,
        Approval: ports.VerifyApproval,
        Execute: ports.Post,
    })
}

func PostReport(ctx context.Context, send heimdall.GuardedOperation[PostInput, Receipt],
    actor *heimdall.Principal, input PostInput, operationKey string,
) (Receipt, error) {
    return send(ctx, actor, input, heimdall.GuardRequest{OperationKey: operationKey})
}
```

## Record outcomes and retry safely

Allocate a stable operation key in the product before the first attempt. Use 1 to 128 ASCII letters, digits, underscores or hyphens. Persist it with the intended effect in the product's operation record. Heimdall derives an operation ID from the product, environment, workspace, action and key. Use the ID from the evidence to correlate the SDK audit with the provider attempt and as a provider idempotency key where supported.

The guard authorizes each attempt. The product owns duplicate suppression, delivery state and consumption. Reconcile a lost reply against the provider before retrying. Reuse the operation key for the same intended send and authenticate and authorize the new attempt. Treat a changed destination, connection generation or payload as a separate intended effect requiring current approval. An authorization allow records permission to attempt delivery. Record accepted, refused and unknown delivery outcomes separately.

| Outcome | Product handling |
| --- | --- |
| `invalid_argument` | Correct the guard profile, registered action or input before dispatch. |
| `unauthenticated` | Obtain current bound identity or fresh authentication evidence. |
| `forbidden` | Stop. A required permission, approval, task binding or effect check failed. |
| `unavailable` or `audit_unavailable` | Stop until required evidence or durable audit is available. |
| `cancelled` or `deadline_exceeded` before dispatch | End the attempt without sending. |
| Provider refusal after dispatch | Surface the product's provider result or error and retain the correlation ID. |
| `outcome_unknown` after dispatch may have started | Record the operation ID and reconcile before any resend. |

Have the connector represent an ambiguous provider failure as `outcome_unknown` when delivery could already have happened. A cancellation-like failure after entering the connector can also produce that category. A cancelled request cannot retract a provider operation. In TypeScript read the ID from `HeimdallError.operationId`. In Go use `errors.As` with `*heimdall.Error` and read `OperationID`. Keep raw delivery data and credentials out of routine logs.
