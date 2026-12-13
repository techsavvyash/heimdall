---
title: Integrate agents in the v0.6 prerelease
---

This guide describes the v0.6 development branch. Use it to prepare and rehearse
the backend integration. Release publication and production cutover qualification
are pending.

An agent has a stable Heimdall subject and starts with zero business grants.
A credential slot identifies one ZITADEL machine account that can be revoked
independently. A registered application client sets a ceiling on what an
authenticated caller can request. The host proves which workload and execution
made this invocation. All four must agree before a protected action runs.

## Prepare the deployment

1. Start with the [[guides/v06-identity|bound identity setup]] for the same product
   and environment. Use managed PostgreSQL, the pinned OpenFGA model, durable
   audit, and a bound human session for the administrative application. Install
   the storage in the order documented in `contracts/persistence/agents/README.md`
   after activating managed reader and writer protocol 6.
2. Use the ZITADEL version pinned in `deploy/verification/versions.json`. Use
   the configured HTTPS ZITADEL issuer and product project audience. Reserve
   the loopback transport profile for local rehearsal. The deployment's
   confidential application, configured by `clientId` and the backend client
   secret supplier, must support `client_secret_basic` introspection for that
   project's audience. Keep that credential separate from the machine's signing
   key and from the issuer management credential. The SDK also uses the
   same-origin discovery metadata, token endpoint, and JWKS.
3. Create one active ZITADEL service account per slot in the organization
   configured in `AgentOptions`. Select `ACCESS_TOKEN_TYPE_JWT` and register
   exactly one RSA key usable with RS256. Leave machine client-secret
   authentication disabled. Keep the private key with the isolated signer.
   Save the provider subject and key ID for enrollment. Wait for the provider's
   account and key lookup to show the intended registration before adding the slot.
   If your deployment requires
   a provider-reported expiry, enable `requireKeyExpiry` in TypeScript or
   `RequireKeyExpiry` in Go. Reported expired keys are refused in either case.
   [Private-key JWT assertions](https://zitadel.com/docs/guides/integrate/service-accounts/private-key-jwt)
4. Supply an organization-scoped management credential on the backend.
   Give it `user.read` for `GET /v2/users/{id}` and
   `POST /v2/users/keys/search`, and `user.write` for
   `POST /v2/users/{id}/deactivate`. The SDK checks the account and exact key
   against the configured organization. Keep key creation in your provisioning
   workflow. [Read a user](https://zitadel.com/docs/reference/api/user/zitadel.user.v2.UserService.GetUserByID),
   [search keys](https://zitadel.com/docs/reference/api/user/zitadel.user.v2.UserService.ListKeys),
   [deactivate a user](https://zitadel.com/docs/reference/api/user/zitadel.user.v2.UserService.DeactivateUser)
5. Configure `AuthorityOptions` with the same human client IDs as your bound
   identity configuration and with the agent application client IDs vouched
   for by your host. Give each client an explicit principal kind, execution
   mode, and permission ceiling. Match the host's client IDs and audience to
   this registry. An agent client ID comes from the independently authenticated
   application binding, even when multiple clients share a project audience.

The examples below use `invoice.read` as a manifest workspace permission.
The product chooses the allowed methods, policies, clients, and roles.

### TypeScript configuration

Supply an established bound identity configuration from the identity guide.
The product supplies both callbacks and the host verifier.

```typescript
import type {
  AgentOptions, AuthorityOptions, IdentityOptions, RuntimeOptions,
} from "@techsavvyash/heimdall-sdk";

export function withInvoiceWorker(
  base: RuntimeOptions & { identity: IdentityOptions },
  adminClientId: string,
  workerClientId: string,
  agents: AgentOptions,
  resolveTask: AuthorityOptions["resolveTask"],
) {
  const authority: AuthorityOptions = {
    clients: [
      {
        clientId: adminClientId,
        principals: ["human"],
        modes: ["independent"],
        administration: [
          "agents.register", "agents.add_credential", "agents.rotate_credential",
          "agents.revoke_credential", "agents.disable", "agents.status",
          "agents.retry_cleanup",
        ],
      },
      {
        clientId: workerClientId,
        principals: ["agent"],
        modes: ["independent"],
        permissions: [{ permission: "invoice.read" }],
      },
    ],
    agents,
    resolveTask,
  };
  return { ...base, authority };
}
```

Pass the result to `createHeimdall` with your exact configuration and manifest.
If the human identity configuration has more than one client, include its
remaining verified client policies as well. Only grant the administrative
controls each application needs. The client ceiling and your
`agents.authorize` callback must both allow the exact operation. The callback
receives the verified human identity, the permission, and the typed operation
target. Keep product approvals in the product's own policy and journal.

### Go configuration

Use the same managed storage and bound identity prerequisites. Pass the returned
options to `heimdall.New`.

```go
package ledger

import (
    "context"

    heimdall "github.com/techsavvyash/heimdall/sdk/go"
)

func WithInvoiceWorker(
    base heimdall.Options, adminClientID, workerClientID string,
    agents heimdall.AgentOptions,
    resolveTask func(context.Context, heimdall.TaskAssignment) (heimdall.TaskLimits, error),
) heimdall.Options {
    base.Authority = &heimdall.AuthorityOptions{
        Clients: []heimdall.ClientPolicy{
            {
                ClientID: adminClientID, Principals: []string{"human"}, Modes: []string{"independent"},
                Administration: []string{
                    "agents.register", "agents.add_credential", "agents.rotate_credential",
                    "agents.revoke_credential", "agents.disable", "agents.status",
                    "agents.retry_cleanup",
                },
            },
            {
                ClientID: workerClientID, Principals: []string{"agent"}, Modes: []string{"independent"},
                Permissions: []heimdall.ClientRule{{Permission: "invoice.read"}},
            },
        },
        Agents: &agents, ResolveTask: resolveTask,
    }
    return base
}
```

Supply `AgentOptions.Workload`, `OrganizationID`, `ManagementCredential`, and
`Authorize` from the product. `AgentOptions.Spiffe` is optional. Start only after
the SDK can read the managed generation and authority storage.

## Prove the workload from the host

Implement `HostWorkloadVerifier` in TypeScript or `AgentWorkloadVerifier` in Go.
Use a product-managed authenticated channel or trusted runtime that mediates every
invocation. For example, a mutually authenticated gateway can verify the peer
and look up one current execution in a host-owned assignment store. The port
accepts opaque transport evidence. Treat a field in a request body, a routing
parameter, or an unsigned header as a selector that still needs verification.

| Call | Evidence returned by the trusted host |
| --- | --- |
| `verifyRegistration` / `VerifyRegistration` | Verified application client ID, exact project audience, workload ID and an optional verified SPIFFE ID. The SDK binds these to the slot. |
| `verify` / `Verify` | The same client, audience and workload, plus the concrete workspace, execution ID, credential ID, execution mode, sender binding, and deadline in Unix milliseconds. Delegated and instructed modes also carry their verified authority reference. |

Use 32 cryptographically random bytes encoded as unpadded base64url for the
sender binding. Reuse the binding only within the same exclusive execution and
prove that it belongs to the current authenticated invocation each time.
Use server-generated execution IDs and bind exactly one workspace. Keep the
host's assignment immutable for an issued handle, including its deadline.
Refuse missing, ambiguous or stale proof.

The product resolves the task's allowed actions and resource incarnations
through `resolveTask` or `ResolveTask`. Derive those limits from the approved
host assignment and current product facts. Match workspace-level permissions
directly. For a resource action supply the resource type and the immutable
resource incarnation used by the SDK. The task deadline must fit within the
authenticated assignment deadline. The resulting task limits narrow authority
and never create a business grant.

| Mode | Authority and host assignment |
| --- | --- |
| Independent | Uses the verified agent's own allowed workspace relationships and rights. Leave the authority reference absent in TypeScript or empty in Go. |
| Delegated | Carries one verified grant reference. Use explicit product depth and lifetime limits and a client configured for delegated mode. The SDK checks the current grant chain and task limits. |
| Instructed | Carries one verified instruction reference. Use a client configured for instructed mode. The SDK checks the initiator's request authority and the executor's own current rights. |

Keep independent and restricted executions isolated. Give each restricted task
only its own execution credential. Keep signing material in an isolated workload
or in a trusted host that exclusively mediates that task's calls. An agent that
can reach another task's credential or an independent signer could start a
different valid execution. Use distinct client policies where ingress or
permission ceilings differ. [[review/identity/agents|Agent isolation and delegation]]

## Register identity and attach a credential

Authenticate the operator through a current direct bound human session. Use
distinct operation IDs for the two approved commands and retain them across
retries. Registration returns the logical subject. Grant any workspace
membership and roles separately using that logical subject and the configured
issuer. Keep workspace administration and machine credential approval separate.

```typescript
import { HeimdallError, type Heimdall, type Principal } from "@techsavvyash/heimdall-sdk";

export async function registerInvoiceWorker(
  auth: Heimdall, operator: Principal,
  registration: { providerSubject: string; keyId: string; workloadEvidence: unknown },
  ids: { register: string; addCredential: string },
  signal: AbortSignal,
) {
  const agents = auth.agents;
  if (!agents) throw new HeimdallError("unavailable");
  const identity = await agents.register(operator, { operationId: ids.register }, { signal });
  return agents.addCredential(operator, {
    ...registration, agentSubject: identity.agentSubject, operationId: ids.addCredential,
  }, { signal });
}
```

```go
func RegisterInvoiceWorker(
    ctx context.Context, auth *heimdall.Client, operator *heimdall.Principal,
    registerID, addID, providerSubject, keyID string, enrollmentEvidence any,
) (heimdall.AgentStatus, error) {
    agents := auth.Agents()
    if agents == nil {
        return heimdall.AgentStatus{}, heimdall.ErrUnavailable
    }
    agent, err := agents.Register(ctx, operator, heimdall.AgentOperationInput{OperationID: registerID})
    if err != nil {
        return heimdall.AgentStatus{}, err
    }
    return agents.AddCredential(ctx, operator, heimdall.AgentRegistrationInput{
        AgentTargetInput: heimdall.AgentTargetInput{
            AgentOperationInput: heimdall.AgentOperationInput{OperationID: addID},
            AgentSubject: agent.AgentSubject,
        },
        ProviderSubject: providerSubject, KeyID: keyID, WorkloadEvidence: enrollmentEvidence,
    })
}
```

Use the returned credential ID only in the host's verified assignment records.
The registration can be used by independently authorized workspaces; each
execution still belongs to the one workspace specified by the host.

## Issue and bind one execution

The product owns the signer. Sign the challenge with RS256 and the enrolled key
ID in the `kid` header. Set `iss` and `sub` to the ZITADEL machine subject.
Set the sole `aud` to the challenge's ZITADEL issuer and `jti` to its
`assertionId` or `AssertionID`. Use integer Unix seconds for `iat` and
`exp`, with an expiry no more than 60 seconds after issuance. Forward the
signed assertion to the SDK with the original opaque flow and verified
workload evidence. The product signer never sends its private key.

The SDK exchanges the assertion directly with ZITADEL and verifies the
returned JWT and its live introspection status for the configured project
audience. It returns an opaque application handle. Keep the handle in the
isolated workload or its trusted mediator. Pass it with current invocation
evidence to the task APIs. Never log the challenge, assertion, handle,
sender binding or raw OAuth tokens.

```mermaid
sequenceDiagram
    participant H as Trusted host and signer
    participant S as Product backend with Heimdall
    participant Z as ZITADEL
    participant D as PostgreSQL and audit
    participant F as OpenFGA
    H->>S: Begin with authenticated workload evidence
    S->>D: Store one execution challenge
    S-->>H: Flow and assertion ID
    H->>S: Signed assertion and invocation evidence
    S->>Z: Exchange assertion and introspect access
    S->>D: Store bound handle digest
    S-->>H: Opaque execution handle
    H->>S: Bind the approved task and authenticate
    S->>D: Commit the task binding
    H->>S: Request the protected action
    S->>F: Check current permission
    S->>D: Commit the authorization decision
    S-->>H: Release the protected result
```

### TypeScript Promise API

The first handler issues a handle for one host-issued execution. Preserve the
handle if the later task binding response is uncertain.

```typescript
import { HeimdallError, type Heimdall, type ExecutionCredential } from "@techsavvyash/heimdall-sdk";

export async function issueInvoiceWorker(
  auth: Heimdall,
  workloadEvidence: unknown,
  sign: (issuer: string, assertionId: string, signal: AbortSignal) => Promise<string>,
  signal: AbortSignal,
) {
  if (!auth.agents) throw new HeimdallError("unavailable");
  const { issuer, assertionId, flow } = await auth.agents.begin({ workloadEvidence }, { signal });
  const assertion = await sign(issuer, assertionId, signal);
  return auth.agents.issue({ flow, assertion, workloadEvidence }, { signal });
}

export async function bindInvoiceTask(
  auth: Heimdall, credential: ExecutionCredential, operationId: string, signal: AbortSignal,
) {
  if (!auth.executions) throw new HeimdallError("unavailable");
  return auth.executions.bind(credential, { operationId }, { signal });
}

export async function requireInvoiceRead(
  auth: Heimdall, handle: string, currentWorkloadEvidence: unknown,
  workspaceId: string, signal: AbortSignal,
) {
  if (!auth.executions) throw new HeimdallError("unavailable");
  const actor = await auth.executions.authenticate({
    kind: "agent", handle, workloadEvidence: currentWorkloadEvidence,
  }, { signal });
  await auth.tenant(workspaceId).require(actor, "invoice.read", { signal });
}
```

To bind, pass `{ kind: "agent", handle: issued.handle, workloadEvidence }` with
the host's verified invocation evidence. Run subsequent protected requests
through `executions.authenticate` with fresh transport evidence. The Effect
service exposes the same `agents` and `executions` methods with cancellation
from the running Effect.

### Go API

```go
func IssueInvoiceWorker(
    ctx context.Context, auth *heimdall.Client, evidence any,
    sign func(context.Context, string, string) (string, error),
) (heimdall.IssuedAgentCredential, error) {
    agents := auth.Agents()
    if agents == nil {
        return heimdall.IssuedAgentCredential{}, heimdall.ErrUnavailable
    }
    challenge, err := agents.Begin(ctx, heimdall.AgentBeginInput{WorkloadEvidence: evidence})
    if err != nil {
        return heimdall.IssuedAgentCredential{}, err
    }
    assertion, err := sign(ctx, challenge.Issuer, challenge.AssertionID)
    if err != nil {
        return heimdall.IssuedAgentCredential{}, err
    }
    return agents.Issue(ctx, heimdall.AgentIssueInput{
        Flow: challenge.Flow, Assertion: assertion, WorkloadEvidence: evidence,
    })
}

func BindInvoiceTask(
    ctx context.Context, auth *heimdall.Client, credential heimdall.ExecutionCredential, operationID string,
) (heimdall.ExecutionReceipt, error) {
    tasks := auth.Executions()
    if tasks == nil {
        return heimdall.ExecutionReceipt{}, heimdall.ErrUnavailable
    }
    return tasks.Bind(ctx, credential, heimdall.BindExecutionInput{OperationID: operationID})
}

func RequireInvoiceRead(
    ctx context.Context, auth *heimdall.Client, handle string, evidence any, workspaceID string,
) error {
    tasks := auth.Executions()
    if tasks == nil {
        return heimdall.ErrUnavailable
    }
    actor, err := tasks.Authenticate(ctx, heimdall.ExecutionCredential{
        Kind: "agent", Handle: handle, WorkloadEvidence: evidence,
    })
    if err != nil {
        return err
    }
    return auth.Tenant(workspaceID).Require(ctx, actor, "invoice.read")
}
```

Pass `heimdall.ExecutionCredential{Kind: "agent", Handle: issued.Handle,
WorkloadEvidence: evidence}` to `BindInvoiceTask`. Once authorization succeeds,
read the invoice within the same workspace and apply the product's own resource
and transaction checks. The SDK rechecks current verification, workspace and
membership state, client ceilings, task limits, and live authorization before
releasing protected decisions.

## Rotate or cut off access

| Authorized operation | Effect |
| --- | --- |
| `rotateCredential` / `RotateCredential` | Register a new single-key ZITADEL account on the existing logical agent. Keep the previous slot's client, audience, workload, and optional SPIFFE ID. The new slot and old slot cutoff commit together. Issue fresh task credentials for the replacement. |
| `revokeCredential` / `RevokeCredential` | Immediately block the selected slot locally. Sibling slots and the logical agent's memberships stay active. |
| `disable` / `Disable` | Immediately block all slots on the selected logical agent. |
| `status` / `Status` | Read the scoped receipt for the original operation ID using its separate administrative permission. |
| `retryCleanup` / `RetryCleanup` | Reconcile issuer deactivation for a bounded batch attached to the original operation. Requires its own administrative permission. |

A confirmed local cutoff applies to the next protected decision even while
issuer cleanup is pending. Work already authorized before the cutoff may finish.
The provider account is deactivated separately so ZITADEL also stops issuing
for that account. Reusing its old assertion cannot restore access through the
SDK. The machine exchange has no refresh path.

Keep the same operation ID and immutable input when replaying a management
command or a task bind. Replay management commands as the original verified
operator. A different payload under the same ID conflicts. To
recover a bind response, keep the original issued handle and verified assignment.
An assertion challenge is single-use. If issuance consumed the challenge and
the handle was lost, start a new authorized host execution instead of replaying
the assertion or attempting to recover the handle from storage.

Cleanup may be `pending`, `unknown`, or `confirmed`. If a deactivation could
have reached ZITADEL, the SDK records the uncertainty and only reads back
issuer state on subsequent cleanup attempts. Keep the local cutoff active and
resolve an unconfirmed upstream state through your organization-scoped
operator workflow. Never attach a retired provider subject to a new slot.
An actor approved to revoke a slot needs separate authorization to read an
operation or reconcile its provider cleanup.

## Optional SPIFFE host proof

If your host uses SPIFFE, configure `spiffe` or `Spiffe` with one expected
trust domain and a trusted verifier. Validate current SVIDs against the
trusted bundle and authenticate the specific workload invocation. Return the
verified SPIFFE ID and the same sender binding your host proves for the task.
Return the expected SPIFFE ID from the host's registration verifier when
attaching the slot. The SDK compares the
registration, verified identity, trust domain, and sender binding. It refuses
a configured SPIFFE binding when the required proof is missing or differs.
[The SPIFFE Workload API](https://spiffe.io/docs/latest/spiffe-specs/spiffe_workload_api/)

Renewal of an SVID for the same SPIFFE ID can continue within a live execution
only when the host proves continuity of the original assignment and sender
binding. A changed sender binding requires a fresh execution. A changed
SPIFFE ID, trust domain, application client, or workload requires a new
approved slot and a cutover that revokes the old slot. An SVID shared by replicas
provides workload identity. Your host must also prove which execution made the
request and isolate it from other tasks. ZITADEL still issues the machine token.
