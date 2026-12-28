---
title: Effect
---

Use the Effect entry point when your application already manages services with Effect. It uses the same [runtime options](sdk/typescript), sessions and authorization rules as the Promise client. Use Node.js 24 or newer.

## Match the host runtime

Heimdall 0.7.0 shares the application's Effect runtime. The supported range is `>=4.1.4 <4.3.0`. If your application already uses a compatible version, keep it and upgrade the SDK. For a new project, you can install both packages together.

```sh
npm install --save-exact https://github.com/techsavvyash/heimdall/releases/download/sdk/go/v0.7.0/techsavvyash-heimdall-sdk-0.7.0.tgz effect@4.2.2
npm ls effect
```

Check that `npm ls effect` or `pnpm why effect` shows the SDK and your application using the same version. Commit the updated lockfile. The [Promise client](sdk/typescript) also needs Effect at runtime. If your package manager does not install required peers automatically, add Effect explicitly.

**Upgrading from 0.6.0** — The older SDK pins Effect 4.1.4 internally. Combining it with Effect 4.2.2 can cause [TS2345 mentioning `NodeInspectSymbol`](https://github.com/techsavvyash/heimdall/issues/99) at `yield* Heimdall`. Upgrade the SDK to 0.7.0 and run your typecheck again. No cast or dependency override is needed.

## Protect a product operation

Provide the layer once around your server. This example uses the [Documents permissions](sdk/index). Authenticate the session, select the workspace and call the product’s write only if `require` succeeds.

```ts
import { Effect } from "effect"
import { type SessionCredential } from "@techsavvyash/heimdall-sdk"
import {
  Heimdall,
  HeimdallError,
  type RuntimeOptions,
} from "@techsavvyash/heimdall-sdk/effect"

export const publish = <A,>(
  credential: SessionCredential,
  workspaceId: string,
  save: (workspace: string) => Effect.Effect<A>,
) =>
  Effect.gen(function* () {
    const auth = yield* Heimdall
    if (!auth.authenticate) return yield* Effect.fail(new HeimdallError("unavailable"))
    const actor = yield* auth.authenticate(credential, { activity: true })
    const tenant = yield* auth.tenant(workspaceId)
    yield* tenant.require(actor, "document.publish")
    return yield* save(workspaceId)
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

Pair the backend’s registered client ID with the current [session handle](identity/sessions). Scope the product write to the same workspace. Pass the request’s abort signal at the boundary where you run the Effect.

```mermaid
sequenceDiagram
    participant P as Product handler
    participant S as Heimdall service
    participant A as Authorization and audit
    participant D as Product data
    P->>S: Authenticate session and select workspace
    S-->>P: Verified actor or typed failure
    P->>S: Require document publish
    S->>A: Resolve authority and persist decision
    alt Allowed and receipt durable
        A-->>S: Receipt confirmed
        S-->>P: Success
        P->>D: Publish in the same workspace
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
| Receive `outcome_unknown` | Keep the operation identifier and follow [recovery](operations/recovery). Avoid automatic retries with another operation identifier |
| Close the scope | Outstanding work is interrupted and joined. Create another scope before new work |
| Encounter a programming defect | Effect retains a defect. Treat the request as failed. Never turn it into a successful permission check |

[Check several permissions](access/permissions) · [Test your handler](sdk/testing)
