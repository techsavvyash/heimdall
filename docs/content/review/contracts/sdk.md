---
title: TypeScript and Go API contract
---

[[review/contracts/index|Contracts]] · **v0.6.0 design contract**. Use the [[guides/v06-migration|migration guide]] for the tested entry points and the [[evidence/v06-release|release rehearsal]] for version and installation checks. The examples below describe the design and omit imports and unrelated error handling.

## Baseline to preserve

| Scope | TypeScript | Go |
| --- | --- | --- |
| Construct a scoped client | `createHeimdall` | `heimdall.New` |
| Human bearer and browser | `tokens.verify`, `createSessions` | `Tokens().Verify`, `NewSessions` |
| Select and discover | `tenant`, `createWorkspaceDiscovery` | `Tenant`, `NewWorkspaceDiscovery` |
| Workspace reads | `roles`, `can`, `require` | `Roles`, `Can`, `Require` |
| Resource reads | `resource`, `createResourceDiscovery` | `Resource`, `NewResourceDiscovery` |
| Managed membership | `memberships.add / assignRoles / remove` | `Memberships().Add / AssignRoles / Remove` |
| Owner lifecycle | `grantOwner / revokeOwner / removeOwner / transferOwnership` | `GrantOwner / RevokeOwner / RemoveOwner / TransferOwnership` |
| Workspace lifecycle | `onboarding.create / get / resume`, `suspend / resume / retire` | `Onboarding().Create / Get / Resume`, `Suspend / Resume / Retire` |
| Recovery | `reconcile` | `Reconcile` |

Preserve optional feature gates, separately authorized operator imports, managed export, SSO provisioning and SCIM/SIEM workers. A machine token cannot silently enter the human verification path. Existing managed ownership rules remain in [[design/managed-ownership-and-retirement|the ownership contract]].

## v0.6.0 additions

Names are relative to the specified receiver. The TypeScript SDK uses [[review/contracts/effect|Effect for runtime composition]]. Expose lazy operations with typed domain failures and structured cancellation through a dedicated entry point. Keep the compatible Promise interface and translate failures at that boundary. A defect must never become a policy denial. Interruption after dispatch must preserve the journal and unknown-outcome semantics.

The Promise interface accepts an AbortSignal. Go takes context.Context first and returns an error alongside values. Domain failures must have the same observable category in both languages.

| Receiver | TypeScript / Go | Arguments and result |
| --- | --- | --- |
| Auth flow | `begin / Begin`, `advance / Advance` | Client, workspace intent and method, then bound flow reference and step evidence. Returns the next permitted challenge, redirect or completed session |
| Client | `authenticate / Authenticate` | Verified transport material and execution selector → SDK-created principal with bound authority. Caller-supplied identity fields cannot construct a principal |
| Agent administration | `register / Register`, `disable / Disable`, `revokeCredential / RevokeCredential` | Authorized administrator, registration or credential reference and operation key → operation status. Registration starts with zero business grants |
| Tenant delegations | `create / Create`, `restrict / Restrict`, `revoke / Revoke` | Actor, target, bounded actions, resources, parent, deadline and operation key → grant status. Task scope is an additional restriction |
| Tenant instructions | `authorize / Authorize` | Initiator, executor and exact effect → bounded instruction reference. Execution rechecks the executor's own rights |
| Sessions | `list / List`, `revoke / Revoke`, `revokeAll / RevokeAll`, `revokeByClient / RevokeByClient` | Authorized actor plus subject, session ID or verified client ID → scoped page or mutation status |
| Managed memberships | `list / List` | Reader, optional fields, limit and cursor → visible members and next cursor |
| Tenant | `permissions / Permissions`, `checkPermissions / CheckPermissions` | Principal, optionally an ordered action list → sorted allowed workspace actions or per-item decisions |
| Resource | `require` with attributes / `RequireWithAttributes` | Principal, permission and trusted per-call attributes → success or error. Registered resolvers supply remaining required facts |
| Resource | `initialize / Initialize`, `grant / Grant`, `revoke / Revoke`, `retire / Retire` | Authorized identity, resource incarnation, bounded relation change and operation key → status |
| Tenant role policy | `read / Read`, `set / Set`, `create / Create`, `update / Update`, `retire / Retire` | Actor and policy scope → revision and allowed configuration. Changes add expected revision and operation key |
| Product operation | `tenant.guard / heimdall.Guard` | Registered resolver, policy and connector → callable that authorizes the resolved operation before dispatch |
| Test package | `createTestHeimdall / heimdalltest.New` | Manifest, memberships, trusted test principals and clock → isolated test implementation |

### Common shapes

| Value | Required semantics |
| --- | --- |
| Principal | Verified issuer and subject, kind, verified client, authentication evidence and one execution mode. Preserve executor, authority subject and initiator independently |
| Flow | Opaque, short-lived, single-use transition reference and safe rendering data. Credential material never appears in flow metadata |
| Page | Items plus opaque continuation or terminal absence. Empty with a continuation is valid. Bind cursor to caller, policy and scope |
| Status | Operation ID and confirmed, pending, failed or uncertain result. Acknowledging an operation is distinct from confirming the effect |
| Decision | One allow or deny per evaluated action. A batch failure cannot be represented as a complete all-denied list |

### Integration ports

A product supplies deployment credentials, trusted storage, a workspace selector and an authoritative resource lookup. The extensions add optional runtime policy readers, typed attribute resolvers, workload verification and registered effect resolvers. The SDK validates provider capabilities at setup. Missing mandatory adapters fail initialization. An unavailable optional capability cannot become a weaker authorization path.

## Failure contract

Use the existing categories from `contracts/error.schema.json`. Surface reauthentication as a safe next step where supported. Keep tokens, provider responses and secret identifiers out of errors.

| Situation | Observable behavior |
| --- | --- |
| Missing or invalid identity | `unauthenticated` |
| Evaluated policy denial | `can` returns false, `require` returns `forbidden` |
| Invalid input, hidden target or stale revision | `invalid_argument`, `not_found` where disclosure is permitted, or `conflict` |
| Missing evidence due to dependency failure | `unavailable` with no protected action |
| Local decision cannot be committed | `audit_unavailable` blocks success |
| Cancellation before dispatch | `cancelled` or `deadline_exceeded` |
| Uncertain dispatched mutation | `outcome_unknown` with recovery reference. Preserve the journal even if the request is cancelled |

Use one stable idempotency key per intended change. Retrying the same payload recovers the existing result. A different payload conflicts. Never mint a new key to escape uncertainty.

[[review/contracts/state|Next · Graph and storage]]

## D6 · Compatibility and release policy

Freeze the operation names, authority boundaries, required inputs, result categories and failure semantics in this contract. Concrete generated declarations and shared wire fixtures must match these decisions before publication. Any mismatch requires an explicit contract change. Example-local variable names and internal table layout are not public API.

| Surface | Commitment |
| --- | --- |
| Existing consumers | Preserve source compatibility where possible. Require migration for every integration unable to enforce D3. Reject incompatible activation. No silent policy activation, broader privilege or automatic schema migration |
| New production APIs | Ship only with parity, supported provider profiles, documented limits and integration proof. Keep incomplete capabilities out of the stable surface. Required features cannot be skipped to publish |
| Platform | Node 24+ and Go 1.24+ server SDKs. Preserve Fetch and net/http integration. Web, native, CLI and agent clients use supported flows against product backends. No SDK secrets on devices |
| Adapters | Preserve core ports, PostgreSQL sessions and optional managed administration. Managed writes require journal and recovery support. SPIFFE remains optional. Reject unmet security requirements at setup |
| Testing | Isolated TS testing entry point and Go heimdalltest package. Support authentication fixtures, roles, can, require, snapshot, time and injected failures. Fail explicitly on unsupported policies. Provider proofs require real services |
| Packaging | Publish @techsavvyash/heimdall-sdk and the checksummed TS tarball together with github.com/techsavvyash/heimdall/sdk/go tagged sdk/go/v0.6.0. Test clean installs and publish a single changelog and migration guide |
| Versioning | Patch updates preserve public shapes and semantics. Until 1.0, breaking changes require a new minor version with explicit migration notes. Mark preview exports separately. Never relax an access check to maintain compatibility |

Version manifest, compiled model and persistence formats separately from package versions. Support mixed TS and Go binaries only for combinations proven against the active schema, policy revision and writer protocol. Stage additive changes offline. Every serving profile must enforce D3 at cutover. Drain incompatible writers before activation. Reject older readers unable to enforce new rules. Roll back only to a proven compatible set or restore coordinated state. Reauthenticate sessions that lack newly required proof.

**Consumer proof** Compile sample clients against installed packages, replay unchanged v1 manifests and decision fixtures, upgrade one backend at a time and verify incompatible activation and rollback are refused. Test CLI and package exports independently of the workspace filesystem.
