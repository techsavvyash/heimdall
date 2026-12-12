---
title: "Resources and attributes"
aliases:
  - design/explorations/v06/resources
---

[[review/index|Review]]  /  [[review/authorization/index|Section overview]]

## The product defines the rule once

**Agreed boundary** The product alone decides what a resource, relationship or action means and how those facts affect access. Heimdall supplies a common way to combine declared permissions and relationships, validate references, check the resulting policy and audit the decision. It never infers privileges from a name such as owner, creator or editor.

For example, one product allows everyone with a workspace-wide editing permission to edit any document. Other editors need both a workspace permission and an explicit assignment. This fragment uses the existing permission expression format. The product declares the workspace permissions and editor relation elsewhere in its manifest.

```json
{
  "edit": [
    ["workspace:document.edit_any"],
    ["workspace:document.edit", "relation:editor"]
  ]
}
```

Each row is an alternative. Every term within a row must pass. A second product that always requires assignment can omit the first row. The handler stays the same in both products.

```typescript
await tenant.resource("document", id).require(actor, "edit", { signal })
```

```go
if err := tenant.Resource("document", id).Require(ctx, actor, "edit"); err != nil {
    return err
}
```

**Dry run** Mira has only document.edit. She can edit a document assigned to her. She cannot edit an unassigned document. If the record was finalized after the check, the product can still reject the change inside its database transaction. Heimdall does not need a concept of finalization.

The product supplies the trusted workspace binding and applies business invariants in its transaction. The SDK enforces identity, scope, membership, lifecycle and audit requirements regardless of which alternative succeeds. See the [[design/explorations/resource-authorization|existing compiler and read contract]].

## Two ways to author one policy

**Agreed for v0.6.0** Developers can write a declarative manifest for straightforward rules or use native TypeScript and Go builders to compose reusable policy fragments. Both produce the same portable, versioned policy. The syntax below is proposed. The JSON example above shows the existing format.

### Declarative · YAML or JSON

This is the same edit rule as above. A developer can review it without running application code.

```yaml
edit:
  anyOf:
    - workspace: document.edit_any
    - allOf:
        - workspace: document.edit
        - relation: editor
```

### Programmatic · TypeScript

```typescript
const assignedEditor = allOf(
  workspace("document.edit"),
  relation("editor"),
)

const edit = anyOf(workspace("document.edit_any"), assignedEditor)
```

### Programmatic · Go

```go
assignedEditor := policy.AllOf(
    policy.Workspace("document.edit"),
    policy.Relation("editor"),
)
edit := policy.AnyOf(policy.Workspace("document.edit_any"), assignedEditor)
```

A product can reuse assignedEditor in several rules. For example, edit could allow either branch while submit requires assignedEditor plus a separate submit permission. A team using TypeScript for administration and Go for its API can publish a single compiled policy and load that artifact in both services.

### Compilation contract

1. Pick one source of truth per policy. Builders construct expressions during authoring. They can use functions and loops to assemble rules. The output contains data only. Reject conflicting definitions of the same action.
2. Normalize manifests and builder output into a shared typed expression tree. Preserve existing manifest behavior and model hashes for unchanged inputs. Reject unknown references, cycles, empty groups and unsupported operations before activation.
3. Compile relationship checks for OpenFGA and retain any required runtime checks in the SDK. Preserve expression grouping across both. An evaluation failure cannot become an allow through negation. Mandatory identity, tenancy and audit checks always apply.
4. Compare canonical output, policy digest, generated model and decision results across TS and Go using shared fixtures. A change in authoring style alone must not change access. Pin the activated policy revision in audit records.

**Review example** Mira has document.edit but no editor assignment. All three forms deny. Adding the assignment allows. Removing it denies again. A separate principal with document.edit_any passes without assignment. None of these permissions bypasses the workspace boundary.

## Attribute-based authorization

**Agreed for v0.6.0** Developers can combine typed application attributes with roles and relationships in either authoring style. The product defines what each attribute means and supplies its value. Heimdall evaluates the declared condition. Examples illustrate the D4 contract below.

### Example · approval limits

A product allows an expense reviewer to approve an expense within their limit, provided they did not create it. It represents both values in minor units of the same currency. The product is responsible for that unit convention. The SDK only compares integers.

```yaml
attributes:
  actor.approvalLimit: integer
  resource.amount: integer
permissions:
  approve:
    allOf:
      - workspace: expense.approve
      - not: { relation: creator }
      - lessThanOrEqual: [resource.amount, actor.approvalLimit]
```

```typescript
const approve = allOf(
  workspace("expense.approve"),
  not(relation("creator")),
  lessThanOrEqual(resource.integer("amount"), actor.integer("approvalLimit")),
)
```

```go
approve := policy.AllOf(
    policy.Workspace("expense.approve"),
    policy.Not(policy.Relation("creator")),
    policy.LessThanOrEqual(resource.Integer("amount"), actor.Integer("approvalLimit")),
)
```

### Dynamic values and registered resolvers

**Agreed for both SDKs** A check can use values passed by the product backend, values fetched by registered resolvers, or both. Each invocation evaluates the policy again. A variable is read when the application passes it. The SDK cannot refresh an old value held by the caller.

| Source | When to use it | Who supplies the current value? |
| --- | --- | --- |
| Explicit per-call value | The handler has already loaded the authoritative record | The application passes the value on every call |
| Registered resolver | Several handlers need the same fact | The SDK invokes the registered backend lookup when that fact is needed for a check |
| Mixed | The handler has the expense but needs the actor's current limit | The application supplies the amount and the SDK resolves the limit |

### Mixed example

The product declares resource.amount as a per-call integer and actor.approvalLimit as a resolver-backed integer. The proposed examples show the authorization step within a backend handler. The record is scoped to the same workspace and resource being checked.

```typescript
const row = await expenses.load(workspaceId, expenseId)
const expense = auth.tenant(workspaceId).resource("expense", expenseId)
await expense.require(actor, "approve", {
  signal,
  attributes: { "resource.amount": row.amountMinor },
})
```

```go
row, err := expenses.Load(ctx, workspaceID, expenseID)
if err != nil { return err }
expense := auth.Tenant(workspaceID).Resource("expense", expenseID)
return expense.RequireWithAttributes(ctx, actor, "approve", heimdall.Attributes{
    "resource.amount": row.AmountMinor,
})
```

**Two consecutive requests** With all other checks satisfied, the first call passes 5,000 and the resolver returns 10,000. Allow. The next call passes 12,000 and the resolver still returns 10,000. Deny. If the second call omits the required amount, fail the check. Never reuse 5,000 from the first call.

### Source safeguards

1. Declare an authorized source for each attribute. Reject conflicting inputs, including attempts to supply a resolver-only limit. Validate and capture per-call inputs before asynchronous evaluation. Never forward arbitrary request fields into the attribute map. Resolve required lookups with the verified actor, product, environment, workspace and resource scope. Reuse a resolved fact within one decision only. A subsequent check resolves it again.
2. Keep the actual executor distinct from the person whose authority was delegated. In this sketch actor means the executor. A policy using the delegator's limit must reference that subject explicitly. Missing executor data cannot silently fall back to another person's attributes.
3. The SDK combines fresh OpenFGA decisions and typed comparisons under the same policy revision. Reject undeclared attributes or incompatible comparisons at compilation. At runtime, missing, stale under the declared freshness rule, malformed or unavailable required facts block the operation. Negation cannot turn an error into an allow.
4. Audit the decision, policy revision and a safe reason code. Keep raw attribute values out of routine audit records. The product enforces the checked versions at commit. If the expense or limit changes, discard the prior decision and reauthorize against current facts.

### Dry run

Assume the reviewer has the workspace permission and an approval limit of 10,000 minor units.

| Expense | Relationship or change | Result |
| --- | --- | --- |
| 10,000 | Reviewer did not create it | Allow at the inclusive boundary |
| 10,001 | Reviewer did not create it | Deny |
| 5,000 | Reviewer created it | Deny regardless of limit |
| 5,000 | Limit lookup timed out | Unavailable, no approval |
| 5,000 | Amount changed to 15,000 before commit | Reject stale write and recheck |

### D4 · Portable policy semantics

Compile YAML, JSON and both builders into the same typed model. Reject duplicate keys, undeclared paths, implicit casts, cyclic expressions and unknown operators before activation. Reject lossy input before conversion. Preserve existing manifest semantics and hashes for unchanged v1 inputs.

| Value | Portable representation |
| --- | --- |
| Boolean and string | Strict booleans and valid Unicode strings. Exact case-sensitive equality, no locale folding or implicit normalization |
| Integer | Signed whole numbers from −9,007,199,254,740,991 to 9,007,199,254,740,991 inclusive. Reject fractions, overflow and nonfinite values. Products choose consistent minor units |
| Timestamp | UTC RFC 3339 with Z suffix and whole seconds or up to three fractional digits. Normalize to integer epoch milliseconds. Reject finer precision. Use one trusted time sample per decision |
| Duration | Nonnegative whole milliseconds within the same safe integer range. Validate conversion of explicit unit strings in configuration. Reject deadline overflow |
| Collection | Homogeneous set of one declared scalar type. Reject nulls and mixed types. Canonicalize ordering and duplicates for the policy digest |

Support same-type equality, ordered integer, duration and timestamp comparisons, typed set membership, allOf, anyOf and not. Reject empty logical groups. Missing required facts, malformed inputs and dependency errors block the decision before negation or combination. A confirmed false is the only false value negation can turn into true. An expiry is exclusive. A request at the deadline fails that grant path.

Actor always means the authenticated executor. Authority subject means the root delegator in delegated mode and the executor otherwise. Initiator is separately bound for instructed work. Never substitute a missing subject. Preserve creator exclusions against the actual executor. A new membership generation cannot inherit old direct privileges.

Test the integer endpoints and the next values outside them, equivalent timestamps, a deadline at the exact millisecond, a missing fact under negation and actor versus delegator attributes. Both SDKs must match on model digest, outcome, error category and audit meaning.

A workspace snapshot cannot establish approval for a particular expense. Check the specific record before acting. The product can keep complex calculations in its own code and supply the resulting typed fact without embedding executable business logic in the portable policy.

## Resource writes

Existing model compilation and scoped reads are the starting point. Add typed writes behind the same parent binding and lifecycle gate. No public tuple writer. The product defines the meaning of a record, loads its authoritative workspace and decides whether a business operation may proceed.

For a separate example, consider a product that also gives creators editing rights. The following rules are policy sketches, not manifest syntax.

| Permission | Proposed rule after membership, client and lifecycle checks |
| --- | --- |
| Edit | Workspace owner, or workspace edit permission together with creator or editor relationship |
| Review | Workspace review permission and confirmed absence of the creator relationship |
| Share | Explicit workspace share permission and applicable record policy |

Creator exclusion applies even to an owner in this example. Explicit precedence belongs in the product policy. Missing creator initialization must block review. An unavailable lookup does not prove absence.

### Creation and membership lifetimes

The backend records the new document and a pending initialization operation together. Derive creator from a verified principal or a separately authorized import. A trusted initializer can write only declared initial relations for that resource incarnation. Hold the record closed until confirmed. A client cannot arbitrarily name a creator or call a general privileged writer.

Use immutable resource incarnations so deleting and reusing a business ID cannot revive old edges. Bind direct privileges to the target's membership generation. Removing and rejoining creates a new generation. **Historical authorship is different.** Preserve a creator fact for exclusion across rejoin, while a positive creator privilege must follow the declared reactivation policy. Default to no restoration of direct privileges. Prove that the compiled model represents both before enabling the combination.

## Grant and revoke

```typescript
const record = auth.tenant(workspaceId).resource("document", id)
const result = await record.grant(actor, {
  relation: "editor", target, expiresAt, idempotencyKey
}, { signal })
// A separate authorized action uses a distinct key.
await record.revoke(actor, { relation: "editor", target,
  idempotencyKey: revokeKey }, { signal })
```

```go
record := auth.Tenant(workspaceID).Resource("document", id)
result, err := record.Grant(ctx, actor, grantInput)
if err != nil { return err }
// Check for confirmation before presenting success.
// A later revocation supplies its own operation key.
revocation, err := record.Revoke(ctx, actor, revokeInput)
if err != nil { return err }
```

```mermaid
stateDiagram-v2
  [*] --> Active
  Active --> Closed: Authorize and journal intent
  Closed --> Pending: Dispatch scoped write
  Pending --> Confirmed: Verify effect
  Pending --> Quarantined: Reply lost
  Quarantined --> Confirmed: Writer quiescent and readback confirmed
  Quarantined --> Closed: Prior writer proven quiescent and retry authorized
  Confirmed --> Active: Commit audit and reopen
```

1. Resolve the trusted parent, validate relation and actor authority, verify target membership and check lifecycle. Coordinate resource, membership and workspace gates in a deterministic order.
2. Bind the operation key to scope, actor, resource incarnation, target generation, relation, expiry, model, policy revision and effect. Same key and payload returns existing status. Changed payload conflicts.
3. Persist authorized intent and close the affected gate before dispatch. Record attempt and outcome. A lost reply is uncertain. Refuse competing mutations and protected operations throughout the affected workspace under [[review/contracts/state|D5 recovery rules]].
4. Reconcile using authoritative readback under the pinned model. A missing edge alone cannot prove a delayed write will never arrive. Require the existing recovery proof before redispatch or reopening. Quarantine when proof is unavailable. A timeout or expired lease is insufficient.
5. Retirement closes access before cleanup. Fence pending writes and retain retirement evidence. A stale grant must not affect a new record incarnation.

## Product-defined limits and consumption

**Agreed boundary** The product composes its rules from relationships, trusted time conditions and typed attributes. It alone defines what counts as a use, when to confirm it and where to record it. Heimdall has no built-in quota, single-use workflow or consumption API. Calling can, require, a batch check or a snapshot never spends a use. Authorization audit remains mandatory.

| Product rule | Input to the policy | Product decision |
| --- | --- | --- |
| Contractor access ends Friday | A relationship with a trusted deadline | Select the deadline and eligible resources |
| An exception may be exercised once | A trusted fact that the exception is available | Decide which event redeems it and record that event |
| An agent can submit five jobs | A current remaining allowance supplied by the backend | Choose whether submission, acceptance or completion counts |

**Time conditions** Evaluate the product's deadline against trusted time. A relationship requiring an unexpired deadline stops granting at that instant even if cleanup runs later. An unrelated grant might still allow the action. Verify behavior across checks, batches and discovery. Reject missing required time evidence. Expiration does not establish that anyone used the grant.

**Dry run** A product counts a job only when its queue accepts it. Previewing the action and checking permission twice consume nothing. If the queue refuses the job, the product leaves the allowance unchanged. On acceptance the product explicitly records one use and supplies the updated fact on the next check. Another product could count a different event without changing Heimdall.

**Concurrency** Two requests may both observe one remaining use. Authorization reserves nothing. A product that promises a hard limit must coordinate its own reservation, confirmation and retry handling. For example, it can conditionally update its allowance and insert an accepted job in one transaction, keyed by a unique operation ID. For an external queue it must reconcile uncertain outcomes before retrying. An allow audit record is never proof of a committed use.
