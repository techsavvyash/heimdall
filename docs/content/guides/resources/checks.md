---
title: Check a record
---

The [expense policy](resources/policies) compares the amount with the current reviewer’s limit. With a limit of 10,000 minor units, the reviewer can approve an assigned expense of 10,000 and must be refused for 10,001.

Load the expense from trusted storage by workspace and business ID. Carry its incarnation and application revision into the write so the product can check that both still match. The SDK verifies the authorization decision and commits its audit before allowing protected work. The product owns validation, persistence, and any usage accounting.

```mermaid
flowchart TD
    A[Verified actor and scoped business ID] --> B[Verified client ceiling and workspace gate]
    B --> C[Current immutable incarnation]
    C --> D[Live membership, relationships and trusted facts]
    D --> E[Evaluate pinned policy]
    E --> F[Commit decision audit]
    F --> G[Product checks versions and commits business change]
```

## TypeScript

```typescript
import type { Heimdall, Principal } from "@techsavvyash/heimdall-sdk";

type Expense = Readonly<{
  id: string;
  incarnation: string;
  version: string;
  amountMinor: number;
}>;

type ExpenseStore = {
  load(workspaceId: string, expenseId: string, signal: AbortSignal): Promise<Expense>;
  approveIfCurrent(workspaceId: string, expense: Expense, signal: AbortSignal): Promise<void>;
};

export async function approveExpense(
  auth: Heimdall, principal: Principal, expenses: ExpenseStore,
  workspaceId: string, expenseId: string, signal: AbortSignal,
) {
  const row = await expenses.load(workspaceId, expenseId, signal);
  await auth.tenant(workspaceId).resource("expense", row.id).require(principal, "approve", {
    signal,
    incarnation: row.incarnation,
    attributes: { "resource.amount": row.amountMinor },
  });
  await expenses.approveIfCurrent(workspaceId, row, signal);
}
```

## Effect

Use the same runtime options. Provide the Heimdall layer around the program. The SDK receives cancellation from the running Effect. The product supplies Effects for its own reads and writes.

```typescript
import { Heimdall, type Principal } from "@techsavvyash/heimdall-sdk/effect";
import * as Effect from "effect/Effect";

type Expense = Readonly<{
  id: string;
  incarnation: string;
  version: string;
  amountMinor: number;
}>;

type ExpenseStore<E> = {
  load(workspaceId: string, expenseId: string): Effect.Effect<Expense, E>;
  approveIfCurrent(workspaceId: string, expense: Expense): Effect.Effect<void, E>;
};

export function approveExpense<E>(
  principal: Principal, expenses: ExpenseStore<E>, workspaceId: string, expenseId: string,
) {
  return Effect.gen(function* () {
    const auth = yield* Heimdall;
    const row = yield* expenses.load(workspaceId, expenseId);
    const tenant = yield* auth.tenant(workspaceId);
    yield* tenant.resource("expense", row.id).require(principal, "approve", {
      incarnation: row.incarnation,
      attributes: { "resource.amount": row.amountMinor },
    });
    yield* expenses.approveIfCurrent(workspaceId, row);
  });
}
```

## Go

```go
package expense

import (
	"context"

	heimdall "github.com/techsavvyash/heimdall/sdk/go"
)

type Expense struct {
	ID, Incarnation, Version string
	AmountMinor              int64
}

type ExpenseStore interface {
	Load(ctx context.Context, workspaceID, expenseID string) (Expense, error)
	ApproveIfCurrent(ctx context.Context, workspaceID string, expense Expense) error
}

func ApproveExpense(
	ctx context.Context, auth *heimdall.Client, principal *heimdall.Principal,
	expenses ExpenseStore, workspaceID, expenseID string,
) error {
	row, err := expenses.Load(ctx, workspaceID, expenseID)
	if err != nil {
		return err
	}
	expense := auth.Tenant(workspaceID).Resource("expense", row.ID)
	if err := expense.RequireAt(ctx, principal, "approve", row.Incarnation, heimdall.Attributes{
		"resource.amount": row.AmountMinor,
	}); err != nil {
		return err
	}
	return expenses.ApproveIfCurrent(ctx, workspaceID, row)
}
```

Use `can` in TypeScript or `CanAt` in Go when you need the evaluated allow or deny. Go also offers `RequireWithAttributes` and `CanWithAttributes` when the product has no explicit incarnation assertion to supply. Reauthorize with current facts if the record or an applicable limit changes before commit.

[List expenses the reviewer can approve](resources/discovery)
