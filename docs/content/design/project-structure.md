---
title: Repository map
---

| Path | Responsibility |
| --- | --- |
| `docs/content/review/` | Consolidated v0.6.0 design, contracts and acceptance scenarios |
| `docs/content/design/` | Decisions and baseline guarantees |
| `docs/content/evidence/` | Historical verification records |
| `contracts/` | Portable schemas, fixtures and checksum-pinned migrations |
| `sdk/typescript/src/` | TypeScript runtime, PostgreSQL adapter, provisioning and CLI |
| `sdk/go/` | Go runtime, PostgreSQL adapter and provisioning |
| `policies/` | Shared authorization model assets |
| `examples/` | Product-owned HTTP integration, business data and flows |
| `tests/integration/` | Provider, recovery and cross-language verification |
| `deploy/verification/` | Pinned service images and verification setup |
| `deploy/local/` and `deploy/helm/heimdall/` | Planned developer Compose stack and Kubernetes chart |

See [[development-workspace|workspace commands]] and [[review/delivery/plan|review gates]]. The product embeds the SDK. Operator jobs run provisioning, migrations and reconciliation explicitly.
