---
title: Policies and attributes
---

An expense application can grant a temporary reviewer assignment to a workspace member. A reviewer can approve an assigned expense within their personal spending limit. The expense's creator remains excluded. The product separately decides who may share expenses.

## Declare the resource

Merge this resource definition into the product manifest. Include `expense.review` and `expense.share` in the workspace permission catalog and grant them through appropriate workspace roles.

```json
{
  "resources": {
    "expense": {
      "relations": {
        "creator": { "kind": "user", "manage": "manage" },
        "reviewer": { "kind": "user", "manage": "manage" }
      },
      "permissions": {
        "approve": [["workspace:expense.review", "relation:reviewer"]],
        "manage": [["workspace:expense.share"]]
      }
    }
  }
}
```

Register `expense: "creator"` in `creatorRelations` or `CreatorRelations`. The manifest defines the actions, relation names and graph mappings. A typed policy replaces the manifest expressions for its resource type. Supply an expression for every declared action when configuring that type. A type without a typed policy uses its manifest expressions.

## Write a policy in YAML

Save this policy as `expense-policy.yaml`. The backend supplies the expense amount from its current record and resolves the actual actor's limit from a trusted source. Use integer minor currency units consistently across both values.

```yaml
schemaVersion: 1
attributes:
  resource.amount:
    type: integer
    source: perCall
  actor.approvalLimit:
    type: integer
    source: resolver
permissions:
  approve:
    allOf:
      - workspace: { name: expense.review, subject: authority }
      - relation: { name: reviewer, subject: authority }
      - not:
          relation: { name: creator, subject: actor }
      - lessThanOrEqual:
          - attribute: resource.amount
          - attribute: actor.approvalLimit
  manage:
    workspace: { name: expense.share, subject: actor }
```

YAML and JSON use the same expression structure. Load YAML with TypeScript `parsePolicyYAML` or Go `policy.ParseYAML`. Load JSON with `parsePolicyJSON` or `policy.ParseJSON`. Supply declarations from the actual manifest in each case. For example, the YAML exclusion in JSON is `{"not":{"relation":{"name":"creator","subject":"actor"}}}`. Export `compiled.canonicalJSON` or `compiled.CanonicalJSON()` when another service needs the same policy artifact.

## TypeScript

The native TypeScript builders produce that same policy.

```typescript
import {
  actor, allOf, compilePolicy, lessThanOrEqual, not, relation, resource, workspace,
  type AttributeResolver, type ResourcePolicyOptions,
} from "@techsavvyash/heimdall-sdk";

const declarations = {
  actions: ["approve", "manage"],
  workspacePermissions: ["expense.review", "expense.share"],
  relations: ["creator", "reviewer"],
};

export const expensePolicy = compilePolicy({
  schemaVersion: 1,
  attributes: {
    "resource.amount": { type: "integer", source: "perCall" },
    "actor.approvalLimit": { type: "integer", source: "resolver" },
  },
  permissions: {
    approve: allOf(
      workspace({ name: "expense.review", subject: "authority" }),
      relation({ name: "reviewer", subject: "authority" }),
      not(relation({ name: "creator", subject: "actor" })),
      lessThanOrEqual(resource.integer("amount"), actor.integer("approvalLimit")),
    ),
    manage: workspace({ name: "expense.share", subject: "actor" }),
  },
}, declarations);

export function expensePolicies(resolveLimit: AttributeResolver): ResourcePolicyOptions {
  return {
    expense: {
      policy: expensePolicy,
      resolvers: { "actor.approvalLimit": resolveLimit },
    },
  };
}
```

## Go

The equivalent Go builders live in `github.com/techsavvyash/heimdall/sdk/go/policy`. Use the same declarations for `policy.Compile`, `policy.ParseYAML` and `policy.ParseJSON`.

```go
package expense

import (
	heimdall "github.com/techsavvyash/heimdall/sdk/go"
	"github.com/techsavvyash/heimdall/sdk/go/policy"
)

func ExpensePolicies(resolveLimit policy.AttributeResolver) (map[string]heimdall.ResourcePolicy, error) {
	compiled, err := policy.Compile(policy.Document{
		SchemaVersion: 1,
		Attributes: map[string]policy.AttributeDeclaration{
			"resource.amount":     {Type: policy.ScalarType(policy.Integer), Source: policy.PerCall},
			"actor.approvalLimit": {Type: policy.ScalarType(policy.Integer), Source: policy.Resolver},
		},
		Permissions: map[string]policy.Expression{
			"approve": policy.AllOf(
				policy.Workspace("expense.review", policy.Authority),
				policy.Relation("reviewer", policy.Authority),
				policy.Not(policy.Relation("creator", policy.Actor)),
				policy.LessThanOrEqual(
					policy.ResourceAttributes.Integer("amount"),
					policy.ActorAttributes.Integer("approvalLimit"),
				),
			),
			"manage": policy.Workspace("expense.share", policy.Actor),
		},
	}, policy.Declarations{
		Actions:              []string{"approve", "manage"},
		WorkspacePermissions: []string{"expense.review", "expense.share"},
		Relations:            []string{"creator", "reviewer"},
	})
	if err != nil {
		return nil, err
	}
	return map[string]heimdall.ResourcePolicy{
		"expense": {
			Policy:    compiled,
			Resolvers: map[string]policy.AttributeResolver{"actor.approvalLimit": resolveLimit},
		},
	}, nil
}
```

## Supply trusted values

Pass the returned map as `resourcePolicies` in TypeScript or `Options.ResourcePolicies` in Go. Register the limit lookup under `resolvers["actor.approvalLimit"]` or `Resolvers["actor.approvalLimit"]`. A resolver gets the verified subject, scoped resource identifiers, a trusted time sample and cancellation. Return `{ value }` in TypeScript or `policy.Observation{Value: value}` in Go. If the declaration includes `maxAge`, include the authoritative observation time using `observedAtMillis` or `ObservedAt`.

For independent and instructed execution, the executor supplies their own authority. For delegated execution, `authority` is the root grantor. `actor` always identifies the executor. Creator exclusions apply to that actor even when the approving authority comes from a different person. A positive creator privilege follows the membership lifetime of the original grant. Missing required facts, stale observations and failed lookups fail the check, including under negation. Use registered resolvers for facts required during task binding and target admission. See the [per-request example](resources/checks) or [managed discovery](resources/discovery).

[Grant access to a reviewer](resources/grants)
