---
title: Using Heimdall with Effect
date: 2026-12-12
---

[[review/contracts/sdk|TypeScript and Go API contract]] · [[review/delivery/plan|Implementation status]]

This example targets the v0.6 integration branch. The public v0.5.0 package predates the Effect entry point. The implementation uses Effect 4.1.4 on Node 24. Add the same Effect dependency to the consuming application so that application and SDK share one installation. Existing Promise users keep importing `createHeimdall` from the package root.

## Protect a product operation

The product supplies its configuration, permission manifest, durable adapters and authorized resource lookup. A route chooses the permission from application code. The browser session authenticates the caller. Only the successful path reaches the product's callback.

```ts
import { Effect } from "effect"
import {
  Heimdall,
  type RuntimeOptions,
  type SessionOptions,
} from "@techsavvyash/heimdall-sdk/effect"

export const readDocument = <A>(
  sessionOptions: SessionOptions,
  request: Request,
  workspaceId: string,
  documentId: string,
  read: (workspace: string, document: string) => Effect.Effect<A>,
) =>
  Effect.gen(function* () {
    const sdk = yield* Heimdall
    const sessions = yield* sdk.createSessions(sessionOptions)
    const actor = yield* sessions.authenticate(request)
    const tenant = yield* sdk.tenant(workspaceId)
    const document = tenant.resource("document", documentId)
    yield* document.require(actor, "read")
    return yield* read(workspaceId, documentId)
  })

export function serve<A, E>(
  configJSON: string,
  manifestJSON: string,
  options: RuntimeOptions,
  server: Effect.Effect<A, E, Heimdall>,
) {
  return server.pipe(
    Effect.provide(Heimdall.layer(configJSON, manifestJSON, options)),
  )
}
```

Provide the layer around the application's server lifetime. Build session handlers once per client at startup when the configuration is fixed. The shortened example constructs the handlers inside the operation to show their dependencies. Select a trusted client configuration on the server. Request parameters select the target, never the actor or the client's permissions. The product must scope the final lookup to the same workspace and document. If business state can change between authorization and use, enforce that state in the product transaction.

```mermaid
sequenceDiagram
    participant P as Product handler
    participant S as Heimdall service
    participant A as Authorization and audit
    participant D as Product data
    P->>S: Authenticate session and select workspace
    S-->>P: Verified actor or typed failure
    P->>S: Require document read
    S->>A: Resolve authority and persist decision
    alt Allowed and receipt durable
        A-->>S: Receipt confirmed
        S-->>P: Success
        P->>D: Read the same workspace and document
    else Denied or dependency failed
        A-->>S: Refusal or failure
        S-->>P: Stop the operation
    end
```

## Lifetime and failure handling

| Situation | What the consumer observes |
| --- | --- |
| Build an Effect without running it | No authentication, permission check or write occurs |
| Run a program with the layer | The service owns its scoped work. The product retains ownership of the connection pool and other supplied resources |
| Call `can` or `require` | A confirmed denial is `false` from `can` or `forbidden` from `require`. Authentication, audit and dependency failures stay typed failures |
| Cancel an in-flight request | Cancellation reaches the work. An interrupt waits for required finalization. A dispatched write can still have an unknown outcome |
| Receive `outcome_unknown` | Keep the operation identifier and follow [[review/contracts/state|recovery]]. Avoid automatic retries with another operation identifier |
| Close the scope | Outstanding work is interrupted and joined. Create another scope before new work |
| Encounter a programming defect | Effect retains a defect. Treat the request as failed. Never turn it into a successful permission check |

Run `pnpm run build` and `pnpm run check:package` to verify imports, declarations and authorization against an isolated installation of the tarball.
