---
title: Managed workspace retirement verification
---

Source `36dba66` implements workspace retirement for both SDKs. The multiple-owner phase has its own [[managed-multiple-owners|verification record]].

- The TS and Go matrix used a workspace spanning three OpenFGA delete batches. It lost the response after the first batch committed, held the mutation gate, rejected resume and competing membership writes, and preserved access to a neighboring workspace.
- Replay returned the pending receipt without redispatching. Recovery required writer quiescence, then deleted the remaining tuples, verified an empty workspace object, and committed the same operation as retired. The completed replay made no provider writes.
- Both SDKs verified the permanent tombstone and empty discovery projection. A new retirement operation and an attempt to insert the same workspace ID failed. A replay of the original create returned its historical receipt while access remained denied.
- The shared audit fixtures cover the retirement event family and reject a different workspace target. The pinned integration tests check the exact intent, attempt, uncertainty, recovery, and confirmation trail.

Local pinned PostgreSQL and OpenFGA run `heimdall-records-a4053b41a5574c2aa45a6c36c0e2ccf5` passed. Run `heimdall-records-8b9c966fdbd8444d8a88fb718651312d` repeated both SDKs against Railway verification OpenFGA with disposable local PostgreSQL and a fixture identity provider. Railway docs deployment `8996de0a-860c-4891-b498-ca8f1d91021f` serves the [retirement API, recovery instructions, and migration guide](https://docs-production-7570859e.up.railway.app/design/managed-ownership-and-retirement).

```sh
HEIMDALL_PROBE_PINNED_ADMIN=1 HEIMDALL_PROBE_SDK_RECOVERY=1 \
python3 tests/integration/postgres-records.py
```

## Published release

The [workspace checks](https://github.com/techsavvyash/heimdall/actions/runs/46879936093) and [paired release build](https://github.com/techsavvyash/heimdall/actions/runs/46879936016) passed for the tagged source. The Ledger and Support journeys in run `heimdall-records-9f5e6be82d9343a584608d57eb5af760` used the published Go tag and a TypeScript archive matching the released bytes. Both recorded 48 matched authorization decisions. The [v0.5.0 release](https://github.com/techsavvyash/heimdall/releases/tag/sdk/go/v0.5.0) includes that archive and its checksum. A clean download, checksum verification, and isolated package install passed. The archive SHA-256 is `c29204c8fcdf3b938f7e11a406aaa3bd04dbe4ef19a543b580ad7f3d704ea6e7`.
