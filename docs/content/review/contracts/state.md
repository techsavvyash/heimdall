---
title: OpenFGA model and durable storage
---

[[review/contracts/index|Contracts]] · Proposed logical schema for v0.6.0. No migrations are applied by this document.

## Authority and graph

The existing store and pinned model are scoped to product and environment. Keep the human identity encoding stable. New object keys must have unambiguous, versioned encodings built by the SDK. Every workspace-owned ID includes the workspace scope. The labels below are conceptual.

```mermaid
flowchart LR
  H[Human] -->|member| W[Workspace]
  A[Agent] -->|eligible| W
  H -->|assigned| R[Scoped custom role]
  R -->|permitted userset| W
  W -->|verified parent| D[Document]
  H -->|editor for membership generation| D
  H -->|grantor| G[Delegation]
  G -->|recipient| A
  G -->|constrained to| D
```

| Object | Relationships | Required invariant |
| --- | --- | --- |
| Workspace | Membership, owner, product roles and enabled custom role usersets | Active membership gates effective workspace access. Preserve last-owner protection |
| Custom role | Assigned principals and product-allowed permission edges | Same workspace at both ends. Stable ID independent of label. No self-escalation |
| Resource incarnation | Trusted parent, initialized creator fact, direct relations and optional expiry | No stale relation after deletion and ID reuse. A missing initialization never proves absence |
| Membership generation | Target identity plus current workspace membership lifetime | Bind positive direct grants to the active generation. Preserve immutable authorship separately for exclusions |
| Delegation | Grantor, recipient and parent links plus bounded targets | Every link must be eligible, live and within its parent. Never union the executor's independent rights into delegated mode |

A grant record alone is insufficient. The SDK intersects graph results with current execution evidence, client limits, trusted conditions and lifecycle gates. Recheck the actual executor against exclusions. For example, an expense creator may not bypass a reviewer exclusion by borrowing another person's authority.

## Logical storage contract

Each key below includes product and environment. Tenant-owned rows also include workspace. Use opaque references or protected identifiers in logs. These are logical records that may extend the existing [shared persistence catalog](https://github.com/techsavvyash/heimdall/tree/sdk/go/v0.5.0/contracts/persistence).

| Record and key | Minimum state | Consistency rule |
| --- | --- | --- |
| Login flow by opaque digest | Session binding, provider, client, challenge, policy revision, deadline | Single-use compare-and-swap transition |
| Session by opaque ID | Subject, client, authentication time, last activity, deadline, family and generations | Read current barriers before protected work. Refresh cannot reset original deadline |
| Revocation barrier by scope and target | Generation, effective time, operation ID | Atomic increment with local audit. Never decrement on retry |
| Agent binding by logical ID and credential reference | Verified provider mapping, binding revision and lifecycle | No private key material. Require proof tying derived credentials to the revoked binding |
| Grant by immutable ID | Mode, immutable bounds, parent ID, participants, deadline, revision and gate | Graph controls relationships. Metadata can only restrict. Reject cyclic lineage or unknown state |
| Policy by scope and revision | Manifest and model digests, active revision, adjustment provenance | Compare expected revision, gate dependent reads during uncertain activation |
| Operation by scope and idempotency key | Payload digest, actor, target generation, model, attempt, status and proof | One durable intent per effect. Recover using original mapping |
| Audit event and outbox by scoped event ID | Immutable event, digest, receipt, correlation and delivery state | Durable acceptance before success. Retry delivery with the same event ID |

Product data, invitation state, usage counters and integration credentials remain outside these records. Runtime session settings can come from a trusted product resolver. No second table of user profiles is required.

## Binding a verified login to a live session

The [[evidence/v06-foundation|paired provider proof]] uses a short-lived login flow and a separate family handle. Only the trusted authentication adapter can submit verified evidence. The binding store persists digests. The encrypted session store owns provider tokens.

1. Begin on the primary before contacting the provider. Save the product, environment, issuer, client, audience and current revocation epoch. A machine flow also fixes the credential and execution IDs.
2. Verify the provider exchange and bind it to the attempt. Check the digest of the one-time flow against the signed identity token nonce or the signed machine assertion identifier. Compare the actual assertion key with its registered slot.
3. Consume the attempt and compare its initial epoch with applicable cutoffs. Serialize this write with revocations. A post-cutoff attempt cannot redeem evidence from a previous one.
4. Read current cutoffs from the primary for each verification. Reserve refresh against one family, then match the old refresh fingerprint, attempt, subject and scope before saving the successor. Keep the absolute deadline.
5. Commit the cutoff and command receipt together. A replay of the same command returns the same revision. A cancelled execution ID stays cancelled. A new independent task receives a new ID.

An active family is authentication evidence. Workspace access still depends on current policy, membership, lifecycle and the authorization audit. This internal port has no product-facing endpoint. The [[review/identity/sessions|session contract]] defines the public controls.

## Portable record format

[The v0.6 record schema](https://github.com/techsavvyash/heimdall/blob/codex/heimdall-v06/contracts/v06-record.schema.json) defines six record kinds. Each record has `formatVersion: 1`, a `kind`, a scope, an opaque ASCII ID and a positive revision. The format version belongs to this record family. PostgreSQL reader and writer protocol versions are separate.

| Kind | Scope | Bound values |
| --- | --- | --- |
| `client` | Product and environment | Verified issuer, provider client ID, audience and lifecycle |
| `session_family` | Product and environment | Exact issuer, human principal, registered client, authentication time, original start and absolute deadline. The snapshot carries product, client, principal and family barrier generations |
| `credential` | Product and environment | Verified issuer and subject pair, logical agent and credential lifecycle. A deployment must bind a provider pair to at most one credential |
| `execution` | Workspace | Client, executor, authority, binding digest and deadline. Delegated execution carries a grant. Instructed execution carries an initiator and instruction |
| `membership_generation` | Workspace | Principal, positive generation and membership lifecycle |
| `policy` | Product and environment, optionally a workspace | Pinned model ID, manifest and model SHA-256 digests, and product-default or workspace-override provenance |

A reference has its own `formatVersion: 1`, kind, scope and ID. Client and principal references use the deployment scope. Grant and instruction references carry the execution's exact workspace. Human IDs reuse the canonical `user:` encoding byte for byte. An agent ID is an opaque local ID scoped to the deployment. Shape and identity encoding prove neither issuer trust nor current authority.

Both SDKs decode bounded UTF-8 JSON with exact, case-sensitive field names and reject duplicate fields, unknown values and ill-formed Unicode. Whole numbers use canonical base-10 notation within the safe integer range. Revisions and membership generations start at one. Barrier generations start at zero. Timestamps here are Unix milliseconds. The family deadline must follow its original start. Refresh must preserve both. In independent and instructed mode, the executor supplies the authority. A delegated execution keeps the root grantor distinct from the executor. The record validator compares kind, scope, ID and revision against trusted operation context. A stale revision is `conflict`. Invalid payload or selection is `invalid_argument`. Unreadable authoritative storage is `unavailable`.

## Write and recovery sequence

```mermaid
sequenceDiagram
  participant P as Product
  participant S as SDK
  participant DB as Journal and audit
  participant F as OpenFGA
  P->>S: Scoped change with stable key
  S->>DB: Authorize, persist intent and close gate
  S->>F: Dispatch under pinned model
  alt Confirmed result
    F-->>S: Authoritative outcome
    S->>DB: Record outcome and reopen safely
    S-->>P: Confirmed
  else Response lost
    S->>DB: Quarantine affected scope
    S-->>P: Unknown with operation ID
    S->>F: Reconcile against original intent
  end
```

## D5 · Uncertain writes

Use the existing [[design/built-in-adapters|managed workspace gate]] for all uncertain workspace graph writes in v0.6.0, including changes to a single record. A broader shared mutation must gate every affected workspace. Unrelated scopes continue where independently safe. A narrower gate needs a later proof that it covers every direct, inherited and discovery path.

| Observed state | Action |
| --- | --- |
| Proven no dispatch | Retry the original intent with the same operation key after rechecking authority |
| Confirmed result | Persist the terminal receipt, reconcile the gate and return the recorded outcome |
| Timeout, cancellation or crash after possible dispatch | Persist recovery-required state. Block protected reads, discovery results and competing writes in scope. Return an unknown outcome to the writer and unavailable to blocked readers |
| Single read matches the desired state | Keep the gate closed. A delayed writer could still change the result |
| Verified writer quiescence and authoritative readback | Reconcile the original intent under its pinned model, recheck preconditions before any retry and commit durable recovery evidence before reopening |

A lost response while changing one North document can temporarily interrupt North. South remains available unless the dependency itself is unavailable. Recovery uses a separately authorized maintenance path. A timeout, lease expiry or operator assertion alone cannot force a gate open. The security cost of a stale allow outweighs the availability benefit of reopening early.

## Migration rehearsal

1. Verify backups, checksum-pinned migrations and exact service capabilities. Capture the current model ID, policy hash and active writer versions.
2. Stage additive records and a candidate model without changing live decisions. Compare both SDKs on unchanged and deliberately changed cases.
3. Drain incompatible writers, gate affected workspaces, reconcile old operations and initialize generation bindings. Confirm every affected grant has a safe mapping before activation.
4. Activate the compatible reader and writer set together. Verify removal, rejoin, strict SSO, directory cleanup and SIEM receipts. A failed cutover keeps access closed until safe restoration.
5. Rollback requires compatible data, model and binaries. Never deploy an older reader that ignores a new revocation barrier.

[[review/contracts/providers|Next · Provider proof and alternatives]]
