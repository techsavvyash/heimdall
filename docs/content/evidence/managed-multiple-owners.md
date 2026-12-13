---
title: Managed multiple-owner verification
---

The opt-in ownership operations in source `c0366a0` use the managed PostgreSQL journal and the same verified quiescence recovery path as membership changes.

| Check | Evidence |
| --- | --- |
| Default behavior | Both SDKs reject explicit owner changes without the manifest opt-in. The legacy single-owner transfer and membership tests still pass. |
| Grant and revoke | Both owners can exercise the test permission after grant. A non-owner administrator cannot promote themselves or demote an owner. Revoke leaves other roles intact. A replay after revocation does not restore ownership. |
| Backfill and transfer | The separately authorized service account can import a nonmember as a member and owner. Transfer to an existing owner preserves the recipient's grant. |
| Last owner | Two simultaneous departure requests leave exactly one owner. The remaining owner cannot revoke their final assignment. |
| Uncertainty | Both SDKs pause workspace access after a lost OpenFGA request and complete the original operation after verifying writer quiescence. |
| Schema | The checksum-pinned managed protocol 2 migration was applied twice in the same disposable database. Both runtimes continued to use restricted database roles. |

Local pinned PostgreSQL and OpenFGA run `heimdall-records-7b822e9bc9284c7781af03acad1c8b88` passed. The same TS and Go administration matrix passed against Railway verification OpenFGA in run `heimdall-records-942cc6889f5445d79721a7be59361e06` with disposable local PostgreSQL and a fixture identity provider. Railway docs deployment `5b41a327-d505-482e-bb69-ed1176b292e9` serves the [ownership and retirement design](https://docs-production-7570859e.up.railway.app/design/managed-ownership-and-retirement). The [GitHub workspace checks](https://github.com/techsavvyash/heimdall/actions/runs/46877736956) exercise the pinned matrix for the committed source.

```sh
HEIMDALL_PROBE_PINNED_ADMIN=1 HEIMDALL_PROBE_SDK_RECOVERY=1 \
python3 tests/integration/postgres-records.py
```
