---
title: "Agents and delegation"
aliases:
  - design/explorations/v06/authority
---

[[review/index|Review]]  /  [[review/identity/index|Section overview]]

**Accepted scope** Support independent, delegated and instructed execution. Keep SPIFFE optional. Every deployment must meet the security requirements of the execution mode it enables. The prerelease branch implements these modes. See [[guides/v06-agents|agent authentication]] and [[guides/v06-delegation|delegation and instructions]] for the backend setup.

## One application service, different entry points

Web, mobile, command-line and tool handlers can each have their own routes and input validation. Each adapter accepts only its configured audiences, clients and proof types. The shared application service receives an SDK-verified actor, resolves the workspace from trusted context and calls the same resource authorization method. No agent framework dependency.

```mermaid
flowchart TD
  P[Verified executor and client] --> M{Bound execution mode}
  M -->|Independent| I[Own grants]
  M -->|Delegated| D[Current grantor rights and every parent limit]
  M -->|Instructed| T[Initiator request right and executor rights]
  I --> S[Workspace and resource checks]
  D --> S
  T --> S
  S --> L[Apply task and client limits]
  L --> A[Durably audit decision]
  M -->|Missing or conflicting proof| X[Audit refusal]
```

A document editor could expose a web form and an integration tool. Both call the same edit function. The tool can omit unsupported operations from its interface. Calling the web route with a restricted tool credential must still fail the client and grant checks.

```typescript
// Shared application service after transport authentication
const record = auth.tenant(workspaceId).resource("document", documentId)
await record.require(actor, "edit", { signal })
return documents.update(workspaceId, documentId, changes)
```

```go
record := auth.Tenant(workspaceID).Resource("document", documentID)
if err := record.Require(ctx, actor, "edit"); err != nil { return err }
return documents.Update(ctx, workspaceID, documentID, changes)
```

The v0.6.0 candidate accepts verified human and agent executions at this boundary. The product still validates data, protects its transaction and supplies the authoritative resource binding.

## One verified actor, one source of authority

| Mode | Authority used | Additional check |
| --- | --- | --- |
| Independent | Executor's own explicit grants | Independent execution enabled for this identity and client |
| Delegated | Original grantor's current rights bounded by every grant | Actual executor is the authorized recipient and satisfies eligibility |
| Instructed | Executor's own explicit grants | Initiator may request this operation on these resources from this executor |

Apply workspace gates, client policy, task limits, applicable SSO and resource constraints in all three modes. Never merge independent rights into a delegated check. A failed delegated request cannot retry under another mode. A mode or grant ID supplied by the caller is a selector only. Validate a trusted binding to the authenticated executor, workload, scope and execution before accepting it.

**Default** Registration gives an agent an identity and zero business permissions. Permit independent rights only through explicit authorization within product and workspace policy. Agent ownership and deployment control confer no implicit authority. A shared agent implementation can serve many workspaces without inheriting rights across them.

For external side effects, apply the [[review/authorization/outbound|outbound authorization boundary]] immediately before the product connector sends the request.

## Four delegation directions

| Grantor → recipient | Dry run | Required refusal |
| --- | --- | --- |
| Human → human | Priya covers Mira's review queue for a week | Priya cannot override a creator exclusion by selecting Mira's authority |
| Human → agent | Mira gives a researcher read access to three documents for fifteen minutes | A fourth document, a write or a request after Mira loses access |
| Agent → agent | A reporting agent passes its authorized read subset to an extractor | A child that requests publish, extends expiry or lacks explicit re-delegation permission |
| Agent → human | An operations agent issues a temporary recovery grant to an eligible operator | A requester asking the agent to promote them without separate delegation authority |

A direct agent-to-agent grant from an agent's own rights and a child of a human delegation have different roots. Both require explicit permission to delegate. Granting a privilege is a separate operation from exercising it. Sensitive handoffs can require independent approval. Require actual actor and authority subject for separation-of-duties checks.

## Task-specific limits and revocation

1. The developer declares which actions can be exercised, delegated or requested, by which principal types and within which client ceilings. Workspace administrators manage assignments and permitted restrictions. Individuals narrow each connection, key or grant further.
2. At issuance check current authority, eligible recipient and parent chain. Bind a concrete maximum action set, resource boundary, product, environment, workspace, expiration, audience and permitted execution mode. An expanding group of resources needs an explicit dynamic policy. Reject unbounded defaults for sensitive actions.
3. Limit each execution further. A read-only task and a delete task for the same agent must have separate execution credentials. A key authenticating a client or principal cannot by itself prove the selected task.
4. Resolve current rights on each protected operation. A demotion shrinks effective authority. A promotion cannot exceed the issued scope. Invalidate old membership generations on removal. Cap child expiry and scope to the parent. Reject cycles, unknown parents, excessive depth and stale or unavailable evidence.
5. Revoking a parent blocks subsequent decisions for all descendants even if cleanup is pending. Narrowing takes effect on the next check. Broadening requires a new authorized grant. Enforce lifecycle gates during uncertain writes. Earlier authorized work may finish under the existing contract.
6. Record the real actor, authority subject, initiator if any, verified client, workload binding, grant lineage, mode, target and outcome without storing credentials or prompt text. Keep mandatory audit on denial too.

Use OpenFGA as the relationship authority. Durable storage holds lifecycle and version evidence, idempotency and audit. A journal entry alone can never authorize. A grant is data evaluated by the backend. Heimdall need not issue its own OAuth tokens or operate an exchange endpoint.

## Dry run the difficult case

A maintenance agent independently has delete permission. Mira delegates reading one file. The restricted execution tries to delete it. The SDK denies because the delegated scope excludes delete. Removing the grant reference must also fail. The execution has no access to the agent's independent credential. If the runtime shares that credential between tasks, the agent can present an independently valid request. No SDK can infer which prompt caused it.

**Security boundary** The trusted host must isolate credentials or mediate every call through a trusted component that binds execution context. Never offer task isolation on the strength of a caller-supplied ID. Decline restricted execution when the deployment cannot enforce this. The product owns the runtime, workflow and instruction contents. Heimdall verifies authority.

## D2 · Execution binding and child grants

Delegation starts disabled. Each product must explicitly configure a positive integer maximum depth and a finite positive maximum lifetime before enabling any delegation. Neither field has an SDK default. Reject activation when either is missing, invalid or outside supported capacity. Never inherit limits from another product.

Count the direct grant as hop one. A depth of one permits direct delegation only. Higher limits still require explicit re-delegation permission at every hop. Apply the product lifetime cap to each grant and restricted task. A child cannot reset the parent clock. Standing delegations require an explicit expiry and a product maximum. A task deadline is the earliest of its requested deadline, configured maximum and all ancestor deadlines. Reject an explicit extension beyond a parent. Never silently renew a task on refresh.

For example, Mira’s product explicitly allows three hops and sets a one-hour lifetime cap. A child issued 50 minutes into a one-hour parent grant has at most ten minutes left.

| Execution | Authority check |
| --- | --- |
| Mira → planner | Verify both identities and Mira's right to delegate. Bind the product, workspace, audience, executor, mode and approved resource set |
| Planner → analyst | Require explicit permission to delegate again. Check that this grant can only narrow the parent |
| Analyst → extractor | Third hop under this product’s configured limit. Further delegation is refused |
| Parent revoked while a task is queued | Reject at execution even if the task was valid when queued |

For a restricted run, use an isolated workload credential with a verified execution binding or a trusted product backend that exclusively holds the credentials and mediates every request. Bind an opaque execution reference to authenticated workload evidence and the immutable grant scope. A caller-supplied task ID or an agent-wide bearer alone is insufficient. A restricted process cannot possess its independent credential or another task's credential. Missing proof blocks activation of that execution profile.

At each use verify current membership generations, recipients, scope, ancestor revisions, expiry, revocation and eligibility. Reject cycles, revoked or unreadable ancestors and widened scope. User promotion does not enlarge a prior grant. Revalidate queued instructions at dispatch and each protected effect, including both the initiator's request right and the executor's current rights. Work that must outlive the initiator needs a separately authorized independent workflow. Never switch modes on failure.
