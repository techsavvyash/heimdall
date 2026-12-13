---
title: Audit and SIEM
---

Heimdall records authorization decisions, role changes and ownership transfers in durable storage. A permission check must complete its local audit before your app can proceed. Your product records whether the business operation actually succeeded.

## Send events to a SIEM

1. Choose a sink ID such as `siem` in the PostgreSQL adapter’s `auditSinks` or `AuditSinks`. Use the same ID in your delivery worker.
2. Configure `createAuditDelivery` in TypeScript or `postgres.NewAuditDelivery` in Go for the product, environment and sink. Supply an HTTPS endpoint and bearer credential. Use a worker login with access to the retained events and permission to update delivery state.
3. Schedule a bounded batch with `deliver(limit, signal)` or `Deliver(ctx, limit)`. Your scheduler runs the worker. The application does not wait for the remote SIEM on each request.
4. Have your receiver acknowledge only events it has durably accepted. If the SIEM uses a different protocol, put a receiver that implements these receipts in front of it.

```mermaid
sequenceDiagram
  participant W as Product scheduler
  participant S as Heimdall SDK
  participant D as PostgreSQL audit outbox
  participant C as SIEM protocol receiver
  W->>S: Deliver a bounded page
  S->>D: Read and claim due event IDs
  S->>C: Send scoped authenticated JSON batch
  alt Accepted events
    C-->>S: Receipt with a subset of event IDs
    S->>D: Acknowledge only the accepted IDs
  else Permanent event rejection
    C-->>S: HTTP 422
    S->>S: Split the batch to isolate the rejected event
    S->>D: Quarantine the rejected singleton
  else Transport or receipt failure
    S->>D: Preserve pending rows for their scheduled retry
  end
```

## Acknowledge deliveries

The JSON request includes `productId`, `environment`, `sinkId`, `eventIds` and `events`. Echo the same scope and return a nonempty, unique subset of accepted event IDs. Deduplicate by product, environment and event ID. A lost response can cause repeat delivery.

Use HTTP 422 only for a permanently invalid event in an otherwise valid batch. The SDK splits the batch and quarantines the invalid event. Requeue it after correcting the cause. Transport failures and invalid receipts leave events pending. Monitor backlog age, pending and quarantined counts, and remaining database capacity.

## Budget for batches

Each [permission snapshot](access/permissions#read-an-audited-batch) opens one parent decision and one child per action. With
PostgreSQL the SDK commits the child requests as a group before querying
OpenFGA. A second transaction records their outcomes. Every child keeps its
own receipt and the original workspace revision.

The audit store reserves **two events, 3,000,000 bytes and 64 delivery slots**
for each pending decision so that completion or recovery can still be
recorded. A 40-action snapshot needs room for 41 simultaneous reservations,
or 123,000,000 bytes. At 256 actions that becomes 771,000,000 bytes. These
figures describe quota headroom. Actual payloads are charged separately.
Allow space for existing history, concurrent requests, sink deliveries and
retention metadata as well. Each new pending decision accounts for four
retention rows including its two reserved rows.

Changing the OpenFGA chunk size leaves those reservations unchanged. If the
store cannot admit the requests, the SDK returns `audit_unavailable` and
withholds the snapshot. Show an unavailable state and investigate capacity.
A product that needs just a few permissions can request them explicitly.

[Recover a pending operation](operations/recovery)
