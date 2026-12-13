---
title: List records
---

Use the [expense policy](resources/policies) to populate a reviewer’s approval queue. Start with records from the selected workspace. Return only the rows Heimdall authorizes.

The product supplies a scoped candidate source and stable query key. The SDK verifies each candidate against current policy. For managed discovery, use `conditions` or `Conditions` to supply facts for the exact incarnation selected by the SDK. The callback receives the verified viewer and scoped record. Its values go through the same audited decision as a direct check. A callback error fails the page and an incarnation mismatch denies that item. A sparse page can have a continuation.

## TypeScript

```typescript
import type {
  Principal, ResourceDiscoveryOptions, ResourceSource, Tenant,
} from "@techsavvyash/heimdall-sdk";

type CurrentExpense = Readonly<{ incarnation: string; amountMinor: number }>;
type LoadExpenseAt = (
  workspaceId: string, id: string, incarnation: string, signal: AbortSignal,
) => Promise<CurrentExpense>;
type CursorSigning = Pick<ResourceDiscoveryOptions, "activeKeyId" | "keys">;

export function expenseDiscoveryOptions(
  source: ResourceSource, signing: CursorSigning, loadAt: LoadExpenseAt,
): ResourceDiscoveryOptions {
  return {
    ...signing,
    source,
    queryKey: "pending-expenses-v1",
    async conditions(record, _viewer, signal) {
      const row = await loadAt(record.workspaceId, record.id, record.incarnation, signal);
      return {
        incarnation: row.incarnation,
        attributes: { "resource.amount": row.amountMinor },
      };
    },
  };
}

export async function listApprovals(
  tenant: Tenant, viewer: Principal, options: ResourceDiscoveryOptions,
  cursor: string | undefined, signal: AbortSignal,
) {
  const approvals = tenant.createResourceDiscovery("expense", "approve", options);
  return approvals.list(viewer, { signal, limit: 20, ...(cursor === undefined ? {} : { cursor }) });
}
```

## Effect

Use the same discovery options with the Effect tenant. Build them from trusted backend configuration and scope the candidate source to the selected workspace before listing.

```typescript
import { Heimdall, type Principal } from "@techsavvyash/heimdall-sdk/effect";
import type { ResourceDiscoveryOptions } from "@techsavvyash/heimdall-sdk";
import * as Effect from "effect/Effect";

export function listApprovals(
  workspaceId: string, viewer: Principal, options: ResourceDiscoveryOptions, cursor?: string,
) {
  return Effect.gen(function* () {
    const auth = yield* Heimdall;
    const tenant = yield* auth.tenant(workspaceId);
    const approvals = yield* tenant.createResourceDiscovery("expense", "approve", options);
    return yield* approvals.list(viewer, { limit: 20, ...(cursor === undefined ? {} : { cursor }) });
  });
}
```

In Go, pass the scoped lookup as the conditions callback.

## Go

```go
package expense

import (
	"context"

	heimdall "github.com/techsavvyash/heimdall/sdk/go"
)

type CurrentExpense struct {
	Incarnation string
	AmountMinor int64
}

type LoadExpenseAt func(ctx context.Context, workspaceID, id, incarnation string) (CurrentExpense, error)

func NewApprovalDiscovery(
	tenant *heimdall.Tenant, source heimdall.ResourceSource, activeKeyID string,
	keys map[string][]byte, loadAt LoadExpenseAt,
) (*heimdall.ResourceDiscovery, error) {
	return tenant.NewResourceDiscovery("expense", "approve", heimdall.ResourceDiscoveryOptions{
		Source:      source,
		QueryKey:    "pending-expenses-v1",
		ActiveKeyID: activeKeyID,
		Keys:        keys,
		Conditions: func(ctx context.Context, record heimdall.ResourceDiscoveryRecord, _ *heimdall.Principal) (heimdall.ResourceConditions, error) {
			row, err := loadAt(ctx, record.WorkspaceID, record.ID, record.Incarnation)
			if err != nil {
				return heimdall.ResourceConditions{}, err
			}
			return heimdall.ResourceConditions{
				Incarnation: row.Incarnation,
				Attributes:  heimdall.Attributes{"resource.amount": row.AmountMinor},
			}, nil
		},
	})
}

func ListApprovals(
	ctx context.Context, discovery *heimdall.ResourceDiscovery, viewer *heimdall.Principal, cursor string,
) (heimdall.ResourcePage, error) {
	return discovery.List(ctx, viewer, heimdall.WorkspaceListOptions{Cursor: cursor, Limit: 20})
}
```

## Continue a page

Use the returned cursor as long as the SDK provides one. Keep its query and workspace fixed. A short page can still have a continuation when some candidates were denied. [Check the expense again](resources/checks) when someone selects **Approve**.
