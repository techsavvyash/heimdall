---
title: "Outbound operations"
aliases:
  - design/explorations/v06/outbound
  - design/explorations/v06/connections
---

[[review/index|Review]]  /  [[review/authorization/index|Section overview]]

**Agreed boundary** Heimdall authorizes an application to attempt a specific external operation. The application sends the request using its own integration. The receiving system authenticates that integration and independently decides whether to accept the call. This works even when the receiving system has never heard of Heimdall.

```mermaid
sequenceDiagram
  participant User as Caller
  participant App as Product adapter
  participant SDK as Heimdall
  participant Tool as Integration platform
  participant API as External service
  User->>App: Request action
  App->>App: Bind account and destination
  App->>SDK: Check actor, connection and action
  SDK->>SDK: Commit security decision
  alt Authorized
    SDK-->>App: Permit this operation
    App->>Tool: Use bound connection
    Tool->>API: Send with external credentials
    API-->>Tool: Provider outcome
  else Denied or unavailable
    SDK-->>App: Stop before dispatch
  end
```

The product maps a local connection ID to an installation in an integration platform such as Composio or Nango. Heimdall checks the rights to use the local connection and perform the requested action. The product calls its integration platform only after authorization succeeds. No external credential passes through Heimdall.

## Example · send a report to a connected channel

Mira asks her assistant to post revision 7 of a report to the North team's private channel. The installed connector can post to fifty channels. Mira can read the report and post in three. Her task authorizes exactly one destination. The connector's broad credential must never expand Mira's authority.

| Owner | Responsibility |
| --- | --- |
| Product developer | Declare actions, choose required checks, resolve immutable targets, enforce business rules and protect the connector |
| Heimdall | Authenticate the actual caller, verify the execution context, enforce all declared permissions and scope restrictions, persist the decision and refuse dispatch on failure |
| Product connector | Resolve the authorized account, invoke the integration platform and handle retries and provider errors |
| Third party | Verify its credential, apply its own scopes and policies, execute or refuse the request |

The product or its integration platform handles consent, credential storage, retrieval, refresh and revocation. Store a scoped connection reference in the product database. Never pass the external token through Heimdall.

## Compose the policy once

The product registers a typed operation in trusted backend code. Callers supply business inputs. They cannot replace the policy, select a weaker authority mode or supply a callback. The following is proposed API syntax. The existing SDK has individual resource checks.

```typescript
const postReport = tenant.guard({
  action: "report.send",
  resolve: resolveDelivery,
  requireAll: delivery => [
    tenant.resource("report", delivery.reportId).permission("export"),
    tenant.resource("connection", delivery.connectionId).permission("use"),
    tenant.resource("channel", delivery.channelId).permission("post"),
  ],
  execute: connector.postResolvedReport,
})

await postReport(actor, input, { signal })
```

```go
postReport := heimdall.Guard(tenant, heimdall.Operation[Input, Delivery, Receipt]{
    Action: "report.send",
    Resolve: resolveDelivery,
    RequireAll: func(d Delivery) []heimdall.Check {
        return []heimdall.Check{
            tenant.Resource("report", d.ReportID).Permission("export"),
            tenant.Resource("connection", d.ConnectionID).Permission("use"),
            tenant.Resource("channel", d.ChannelID).Permission("post"),
        }
    },
    Execute: connector.PostResolvedReport,
})
receipt, err := postReport(ctx, actor, input)
```

The developer wires the resolver, policy and connector once in the application composition layer. Web routes, CLI handlers, workers and agent tools call the guarded operation. Scope it to the trusted workspace. Keep the raw connector private. No special branch for an assistant.

### What the guard must do

1. Accept an SDK-verified context. Check the declared action under exactly one execution mode. Check client restrictions, workspace, identity freshness, SSO and grant eligibility. An instruction must permit this specific request by the initiator and execution by the executor.
2. Resolve a trusted, immutable description of the effect. Verify the report revision, workspace, connection generation, external account and destination together. Reject arbitrary URLs or caller-supplied credential references. Resolution should use local records. If discovery itself needs a remote call, guard that read separately.
3. Check every required relationship against the same scoped execution. Validate task restrictions against the complete effect, including the permitted destination. A read grant cannot imply export. Bind any exact-content approval to a version or digest. The product owns the meaning of that content.
4. Fail closed on missing evidence, empty or invalid policy, cancellation, dependency failure or any refusal. Correlate all required decision receipts. Persist the final authorization before invoking the connector. Never return a reusable boolean permission slip.
5. Invoke the registered connector with the resolved data only. It must use the bound account and revision. Do not re-resolve a mutable alias, follow a redirect to a different destination or silently switch credentials. Reauthorize any changed effect.
6. Keep authorization and provider outcome separate. An allow records permission to attempt the call. The product records accepted, refused or unknown delivery against the same operation ID. Redact payloads, credentials and secrets.

## Dry runs

| What changes? | Expected outcome |
| --- | --- |
| The assistant replaces the private channel with a public one it can normally use | Task restriction denies. Zero external calls |
| The report is readable but cannot be exported | Deny even when the connector could send it |
| The connector is reconnected to a different account | Reject the stale generation and require new authorization |
| A queued job runs after Mira's delegation is revoked | Rebuild verified context and recheck at dispatch. Enqueue-time approval is insufficient |
| Audit storage is unavailable | Do not call the connector |
| The provider returns 403 after Heimdall allowed | Surface the provider refusal. Never retry with a more privileged credential |
| The request times out after sending | Treat delivery as unknown. Reconcile before retry, reuse provider idempotency where available and reauthorize each attempt |
| An agent can read the provider secret or reach an unguarded connector | The deployment cannot claim enforced mediation. Isolate credentials and remove the bypass |

## Limits and review decisions

The guard operates inside a trusted product process. It cannot intercept arbitrary network traffic or inspect what a callback really sends. Keep integration credentials outside untrusted execution and restrict network paths where direct calls would bypass policy. The SDK cannot retract a request already dispatched. A remote write and a local audit record do not share an atomic transaction.

**v0.6.0 scope** Keep individual require calls available. Offer a composable guard for named operations with mandatory all-of checks, typed resolution and a single registered execution callback. Avoid a general-purpose policy language. Test that denial invokes the callback zero times and an approved attempt invokes it once. This is not an exactly-once delivery guarantee.

**Effect-specific safeguards** Compose recent authentication from verified authentication time and require a trusted product-supplied approval fact when applicable. The product binds its approval to the exact effect, checks its validity and handles consumption. No additional approval workflow or credential storage in the SDK.
