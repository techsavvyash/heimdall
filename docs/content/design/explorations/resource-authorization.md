---
title: Product-defined resource authorization
date: 2026-12-01
---

> [!note] Design proposal
> This extends workspace RBAC with product-defined resources. The selected workspace contract remains in [decisions](design/decisions). API names and scope below are proposals for review.

A product should be able to decide whether a principal may perform an action on a specific resource using the same Heimdall client it uses for workspace access. Heimdall provides the vocabulary, safety checks, and audited operations. Each product provides the resource model and supplies the authoritative facts about its own objects.

## Responsibility boundary

| Heimdall provides | The integrating product provides |
| --- | --- |
| Versioned resource types, relations, permission expressions, and explicit mutation authority. | Which types and actions exist, how permissions compose, and who may manage each relation. |
| Product and environment isolation, scoped resource references, parent binding validation, fresh authorization checks, and durable decision audit. | Authoritative resource identity, ownership scope, lifecycle, and tenant-scoped database queries. |
| Audited grant and revoke operations with idempotency and uncertain outcome recovery. | Business workflows, such as invitations, consent, approval, activation, access to external credentials, and effect delivery. |
| Bounded discovery with verified results and explicit continuation or incompleteness. | Candidate enumeration and application-specific filters, such as which archived objects to show. |

A primitive earns a place in Heimdall if another product can use it unchanged with a different manifest and domain vocabulary. Charge limits, trigger behavior, signature issuance, and invoice state are product rules. OpenFGA evaluates relationships. PostgreSQL and the product's transactions coordinate business state and effects.

```mermaid
sequenceDiagram
  participant Caller
  participant Product as Product backend
  participant SDK as Heimdall SDK
  participant FGA as OpenFGA
  participant Audit as Durable audit
  Caller->>Product: Request action on resource
  Product->>Product: Resolve resource and trusted scope
  Product->>SDK: Check verified principal and resource permission
  SDK->>FGA: Check pinned model in product store
  FGA-->>SDK: Relationship result
  SDK->>Audit: Commit decision
  SDK-->>Product: Allow, deny or error
  Product->>Product: Enforce local conditions and execute on allow
```

## Compiler and read API checkpoint

The compiler and read API are implemented together in TypeScript and Go. This is a review checkpoint for the workspace-owned scope. Resource write operations, lifecycle transitions, and privileged principal enumeration still need a shared durable mutation contract before the feature is ready to release.

A manifest may declare a resource type with a map of direct relations and a map of permissions. A relation names an eligible target kind and the resource permission required to manage it. The supported target kinds are a user and the parent workspace's members. Each permission contains a list of alternatives. All terms within one alternative are required. One successful alternative is sufficient, subject to current parent workspace membership.

```json
{
  "resources": {
    "invoice": {
      "relations": {
        "reviewer": { "kind": "user", "manage": "manage" }
      },
      "permissions": {
        "manage": [["workspace:members.manage"]],
        "review": [["relation:reviewer"], ["workspace:invoice.approve"]]
      }
    }
  }
}
```

The workspace permissions here must already be declared by the product. Keep the compiler's model hash, relation mappings, model ID, and manifest version pinned together. Existing manifests with no resources keep the same model and hash. A resource's canonical OpenFGA object includes the type plus a SHA-256 of its workspace ID and resource ID, joined by a colon. IDs cannot contain colons. The product and environment stay separated by their pinned stores. The SDK derives the authorization parent from the verified scope and supplies it as a contextual relationship. Operators must not create stored parent tuples for these types.

A backend supplies a read-only `resourceAccess` adapter (`Options.ResourceAccess` in Go). It confirms that the requested type, ID, and workspace correspond to a current active resource. It must enforce the actual ownership binding and return false for missing and inactive objects. The SDK checks verified identity, tenant policy, any managed lifecycle gate, the authoritative resource binding and the graph. It records the resource ID and authorization outcome before returning a decision.

```ts
const invoice = heimdall.tenant(workspaceId).resource("invoice", invoiceId);
await invoice.require(principal, "review", { signal });
```

```go
invoice := client.Tenant(workspaceID).Resource("invoice", invoiceID)
if err := invoice.Require(ctx, principal, "review"); err != nil {
    return err
}
```

For listing, use `tenant.createResourceDiscovery` or `Tenant.NewResourceDiscovery` with a scoped candidate source, cursor signing keys, and a stable query key that identifies the source and filter revision. Each candidate has a resource ID, name and scan position. A short or empty result can have a continuation. The cursor binds actor, workspace, type, permission, query, manifest version and model. An explicit resource check is still required before use.

## Shared primitives

- **Typed resource reference.** Bind object type and stable ID to the configured product and environment and its immutable authorization scope. For a workspace-owned resource, the product resolves the real workspace from its registry or database. Heimdall verifies the registered binding before evaluating it. The supplied route ID alone cannot select a parent. Two workspaces may reuse a business ID and still resolve to different authorization objects.
- **Relations and expressions.** The manifest declares named writable relations and named computed permissions. Start with direct principals, inheritance from the bound parent's effective permissions, and bounded union and intersection. A parent-members userset can express a workspace-wide grant. Restrict it to the resource's own parent. The compiler owns tuple types, model validation, stable identifiers, and deterministic TS/Go output. Use the verified issuer and subject representation. New principal types need their own verification contracts.
- **Mutation policy.** Each writable relation declares who can grant or revoke it, and the allowed target kinds and scope. Computed permissions and the parent link are unavailable to ordinary grant operations. A valid write shape is insufficient without mutation authority. Bind retries to actor, resource, operation, relation, target and model version. Preserve durable intent and recovery rules when the remote outcome is unknown.
- **Access scope.** Initial proposal covers active members of the resource's workspace. Direct grants, inherited roles and workspace-wide grants respect that boundary. Guest principals, owner-scoped objects and possession-based sharing need explicit scope contracts. In particular, a wildcard denotes a broad audience. Link possession is separate evidence that must be scoped, revocable, and kept out of ordinary discovery.
- **Lifecycle.** Creation establishes the scoped parent before activation. The product owns business lifecycle and can use a managed adapter for authorization state. On deletion, close the authorization gate before tuple cleanup. Cleanup can run in resumable batches. Reparenting, if supported, is a privileged migration with explicit grant handling. Reusing an identifier must never restore a retired object's grants.
- **Discovery.** Page through trusted, scoped resource or principal candidates and check each returned item. Bind cursors to caller, scope, permission, query, source position and model. Return continuation when a budget is reached, including for an empty page. Reserve any completeness claim for a verified access path. An omitted item from a partial graph query cannot justify destructive reconciliation. See [[shared-sdk-contract]] and [[evidence/phase-2-openfga-limits]].
- **Enforcement and audit.** Distinguish denied, invalid, unavailable and uncertain mutation outcomes. Honor the current workspace lifecycle, identity freshness and enterprise policy. Use the pinned model and fresh relationship decisions. Durably record authorization before returning allow. Audit product effects separately and correlate them by operation ID. See [[audit-contract]].

## Two independent integrations

| Primitive | Dough uses it for | Ledger uses it for |
| --- | --- | --- |
| Typed resource | An `app` in a workspace. | An `invoice` in a workspace. |
| Parent inheritance | A team permission grants `app.manage`. | A finance permission grants `invoice.read`. |
| Direct relation | An eligible member becomes an app `invoker`. | An eligible member becomes an invoice `reviewer`. |
| Computed permission | `app.invoke` can combine direct grants and workspace permissions. `app.sign_as` is a separately configured action. | `invoice.review` can combine direct assignment and inherited authority. `invoice.approve` is separately configured. |
| Product policy after allow | Decide whether a deployment is runnable, which credential it may use, and how to schedule or retry a trigger. | Decide whether an invoice is open, whether dual approval is required, and how to commit or retry the payment workflow. |

The same Heimdall implementation must run both integrations independently. Names such as app, invoice, sign as, and review live in their manifests. A named relation carries only the permissions that manifest explicitly derives from it. For example, a request to act as an app might require both a Heimdall permission and a separate credential policy in Dough.

## SDK operations for both languages

| Operation | Contract |
| --- | --- |
| Resolve a typed resource | Accept an authoritative scope and registered ID. Verify the binding and reject unknown types and mismatched scopes. |
| Check or require a permission | Accept a verified principal and the scoped reference. Evaluate the declared action and record the decision before returning. |
| Grant or revoke a relation | Accept the verified actor, typed target and operation ID. Enforce mutation policy and lifecycle. Return confirmed or recoverable status. |
| List accessible resources | Authorize the caller and scope. Page over product candidates and check each result. Provide an authenticated continuation. |
| Enumerate eligible principals | Treat this as a privileged operation with a declared candidate source. Filter by current effective access. Specify completeness and visibility before supporting reconciliation. |
| Retire a resource | Close the authorization gate, record the operation and reconcile bounded cleanup without exposing stale grants. |

Preserve workspace APIs and manifest behavior. Keep the effective model ID, relation mappings and manifest version pinned together. Enabling a new resource model requires explicit migration and activation. Existing workspace tuples retain their meaning. A resource write under an old mapping cannot be replayed under a new mapping.

## Write contract required before release

The read API has no public raw tuple writer. Before exposing grant or revoke, bind the durable intent to the verified actor, resource, target, relation, model and requested effect. Serialize dispatch against the resource authorization gate. If the provider outcome is unknown, keep the resource quarantined until readback confirms the desired result or there is evidence that the original writer is quiescent. A retry must not dispatch a competing write based on a timeout alone.

Direct grants also need an explicit membership lifetime. Removing a member already denies a fresh resource check through the parent gate. An old direct relation can become effective again if the same person rejoins. Choose a per-membership generation on direct grants or prove complete cleanup before reactivation, with concurrent writes fenced. Include a regression for remove, re-add and a delayed grant. User-facing grant management and retirement depend on this gate. Computed inheritance and workspace-wide access continue to follow the current membership and declared policy.

## Review and acceptance

- Compile both product manifests in TypeScript and Go. Each manifest produces its own deterministic model and hash, with matching results across the two languages.
- Check a direct grant, inherited permission, same-parent userset and explicit mutation authority for both products. A mismatched scope, second product or unrelated workspace user is denied. Removing membership denies access even if old tuples remain. Reactivation must not silently restore retired grants.
- Verify independent action semantics. App invocation carries no automatic signing authority. Invoice review carries no automatic approval authority.
- Dry-run activation, concurrent mutation, lost responses and deletion with pending cleanup. A resource closed to authorization stays closed while the remote graph converges. Local audit failure blocks success.
- Exercise sparse and empty discovery pages, copied cursors, dependency failure and data changes between pages. A partial result never stands in for an exhaustive list.
- Review owner-scoped resources, constrained link sharing, guest access, workspace owner promotion, and full principal enumeration separately. Track runtime compatibility and unrelated integration gaps separately from the resource model.

The first review decision is whether this scope covers both the direct and inherited authorization cases without an application-specific exception. Then settle the manifest grammar, the authoritative binding adapter, and the typed mutation contract before implementation.

## Verification of the read checkpoint

The shared Ledger and Support fixtures compile to the same expected artifact in TypeScript and Go. The resource probe installs the compiled models into disposable stores on pinned local OpenFGA 1.22.0 and on the Railway verification service. Both public runtime paths run scoped checks, durable decision receipt validation against a test audit port, and cursor discovery against those live models. The probe also checks direct and inherited grants, parent-userset access, separate workspace IDs, and fresh membership revocation. This is evidence for the read checkpoint. It does not verify release artifacts or a production resource-write integration.
