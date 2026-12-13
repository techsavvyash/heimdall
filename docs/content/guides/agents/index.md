---
title: AI agents
---

Give each assistant a stable identity and restrict what each task can do. The product runs the agent, chooses the tools and keeps external credentials. Heimdall authenticates the caller and enforces the permissions you grant.

## Choose whose authority to use

Suppose Alex asks a research assistant to read one report. The answer depends on **whose access the assistant needs**.

| Mode | Example | Whose permission is checked? |
| --- | --- | --- |
| Independent | An assistant runs its own scheduled indexing job. | The assistant’s own permission. |
| Delegated | Alex grants the assistant read access to a report on Alex’s behalf. | Alex’s current authority, narrowed by the grant, the executor’s eligibility and the task. |
| Instructed | Alex asks an assistant with its own report access to read it. | The assistant’s permission plus Alex’s right to request this work. |

A read-only task stays read-only even if Alex can delete the report. Use a separate task and an explicit grant for a different action.

## Connect an agent

1. [Set up agent authentication](agents/setup). The trusted host proves which application and workload made the request.
2. [Register an identity and credentials](agents/credentials). Give each credential its own ZITADEL machine account so that you can revoke it independently.
3. [Bind an execution](agents/execution) to one task, workspace, mode, deadline and set of targets.
4. [Delegate or instruct](agents/delegation) when work crosses a human or agent boundary.
5. [Guard outbound calls](agents/outbound) before the product uses an integration credential.

## Keep assistants separate

Register two assistants as distinct identities when you want different permissions or audit histories. Use separate credential slots for two installations of the same assistant when they should share permissions but be revocable independently. Registration creates no business permissions. [Grant membership](access/workspaces) explicitly.
