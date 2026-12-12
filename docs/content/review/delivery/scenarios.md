---
title: End-to-end acceptance scenarios
---

[[review/delivery/index|Delivery]] · The last column counts results for the [[evidence/v06-release|qualified v0.6.0 candidate]] at `4221f8a`. The 30 scenarios expand to 948 individual checks. The [[review/delivery/validation|validation map]] links each scenario to its probes.

## Reference journey

Use two products, Editor and Support, with North and South in each. Give Mira an Editor North editing role and an Editor South read role. Support starts with no grants. Bind a restricted integration and two distinct credentials for one agent.

```mermaid
sequenceDiagram
  participant Mira
  participant App as Editor
  participant SDK as SDK
  participant Graph as OpenFGA
  participant Audit as Durable audit
  Mira->>App: Sign in and select North
  App->>SDK: Resolve permitted actions
  SDK->>Graph: Fresh membership and batch checks
  SDK->>Audit: Commit all outcomes
  SDK-->>App: Show edit action
  App->>SDK: Authorized administrator removes Mira
  SDK->>Graph: Remove membership
  SDK->>Audit: Record confirmed removal
  Mira->>App: Submit earlier edit
  App->>SDK: Require edit again
  SDK->>Graph: Check membership
  SDK->>Audit: Commit denial
  SDK-->>App: Refuse before database write
```

A successful run also shows South still readable. Support refuses the Editor token. A valid Support sign-in alone grants no membership. Repeat with the TS and Go services exchanging writer and reader roles.

## Acceptance matrix

| ID | Exercise | Required observation | Passed |
| --- | --- | --- | ---: |
| I1 | Complete custom login on a new device, cancel and replay the callback | Verified principal on success. No session on wrong state, client or replay | 66 |
| I2 | Exercise public, invite-only, verified-domain and SCIM-only entry | Each policy grants only the intended starting roles. An invitation cannot bypass strict SSO | 48 |
| I3 | Switch between two independent directories, disable a SCIM account and replay an earlier activation | Require target SSO evidence. No email-based identity merge or resurrection | 56 |
| I4 | Change workspace timeout at runtime and refresh the native app | Target reauthentication enforced, unrelated workspace unchanged. Background refresh grants no extra time | 58 |
| I5 | Revoke one session, a subject and then one registered client | Matching old sessions fail, unrelated sessions survive. Retrying the operation preserves newer logins | 52 |
| I6 | Revoke a credential for every enabled profile and immediately retry on another replica, then simulate revocation-store failure | Refuse the first post-commit request and refresh without waiting for expiry. Fail closed on outage. Verify unaffected credentials separately | 146 |
| I7 | Attempt a disabled method on a clean device and during recovery, including a direct request for phone-only enrollment | Do not offer the method or create a session, account or grant. No fallback around strict SSO. Verify an enabled method still works | 30 |
| I8 | Use native S256 PKCE through a system browser, then a separate CLI session. Race refresh with rotation and logout | Reject wrong verifier, redirect and replay. No old family can recreate access. Unrelated client survives | 28 |
| A1 | Human to human, human to agent, agent to agent and agent to human | Confirm actor and authority separately. Reject ineligible recipient, cycle, excessive depth and broadened child scope | 48 |
| A2 | Run a read-only delegated task beside an independent delete task | Reject credential substitution, mode fallback and target substitution. Parent revocation stops all descendants | 20 |
| A3 | Instruct an agent to perform an action the human cannot perform directly | Require separate request permission and executor authority. Neither alone suffices | 12 |
| A4 | Revoke credential A while B remains valid on the same agent | Refuse A-derived requests and refresh. Preserve B. Prove the underlying binding | 14 |
| A5 | With a product-configured maximum of three hops, attempt the fourth hop, reach the exact task deadline and remove the initiator before dispatch | Reject each operation without switching authority mode | 12 |
| A6 | Omit each delegation limit in turn, supply zero or unbounded values, then configure depth one and a finite lifetime | Invalid activation fails. Only the valid configuration permits a direct grant. Reject child grants and excessive deadlines | 18 |
| A7 | Register two agents and two clients sharing an audience. Send identical operations through different routes and a worker | Verify machine, client and required instance independently. Reject spoofed client, ambiguous evidence and restricted admin calls, including after rotation | 28 |
| P1 | Compare 40 actions, forced batch splits, reordered results and a missing item | Equal to individual checks on a stable graph. No partial snapshot on error. Audit each decision | 14 |
| P2 | Run the same policy as JSON, YAML, TS and Go with changing attributes | Equal canonical model and decisions. Missing facts cannot allow through negation | 24 |
| P3 | Toggle both role controls independently and race two changes | All four modes enforce product bounds. Stale revision fails. No other tenant changes | 32 |
| P4 | Grant a resource, lose a reply, retire it and reuse its business ID | Gate stays closed until safe recovery. No reactivation of old rights after reuse or rejoin | 16 |
| P5 | Read an authorized member page, then revoke reader access | Opaque cursor cannot bypass a fresh decision. No leaked profiles or cross-tenant counts | 36 |
| P6 | Change outbound account between approval and dispatch | No connector call on mismatch. Credential handling stays external. No SDK consumption on check | 12 |
| P7 | Repeat D4 boundary fixtures through YAML, JSON, TS and Go | Safe integer limits, timestamp precision, missing data and actor selection agree on both SDKs | 32 |
| P8 | Lose a write response while a stale writer is still possible. One read already matches | North remains closed until verified quiescence, reconciliation and durable recovery. South remains independent | 16 |
| P9 | Test a direct grant, inherited access, creator access and explicit exclusion before, at and after expiry. Remove and rejoin | Checks and discovery agree with the declared policy. Prior membership rights stay inactive. Only product confirmation can spend a use | 36 |
| P10 | Repeat the reference journey with overlapping IDs, a second environment and then a fixed workspace | Reject wrong audience, workspace substitution, stale discovery and cross-store access. Verify the actual business rows returned | 20 |
| O1 | Interrupt audit writes and later interrupt SIEM delivery | Local failure blocks work. Export outage preserves replayable receipts and stable IDs | 16 |
| O2 | Install from clean Compose and Helm environments and repeat seed or upgrade | No duplicated grants, regenerated secrets or demo accounts in Kubernetes defaults | 8 |
| O3 | Upgrade v0.5.0 consumers and reinstall the candidate artifacts in isolation | Block legacy clients without D3 proof. Confirm migrated clients work and an older reader cannot bypass revocation | 18 |
| O4 | Run the supported test-helper cases with network access disabled and repeat against real adapters | Matching decisions, time boundaries and error categories. Unsupported features fail explicitly. Production entry points exclude test utilities | 8 |
| O5 | Retry onboarding, import membership, add owners, transfer ownership, race last-owner removal and retire a workspace | Same operation recovers once. Changed payload conflicts. Preserve an owner until retirement. No surviving access after retirement. Verify every administrative receipt | 24 |

Capture sanitized inputs, actual decisions, persisted effects, operation IDs, policy revision and audit receipts. Show the absence of a business write or external dispatch on denial. Distinguish in-flight work from requests starting after revocation.

[[review/delivery/validation|Next · How to prove these scenarios]]
