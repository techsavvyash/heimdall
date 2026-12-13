---
title: v0.6.0 workspace member directory checkpoint
date: 2026-12-12
---

The TypeScript and Go managed directory implementation at `69d3bd1` was exercised against OpenFGA 1.22.0 using the image digest in `deploy/verification/versions.json`. The run used Node 24.13.1, pnpm 12.10.1, Go 1.26.11 and Docker Engine 24.0.2.

```sh
nvm use
pnpm install --frozen-lockfile
pnpm run check
sh tests/integration/membership-directory-local.sh
pnpm --filter @techsavvyash/heimdall-sdk exec vitest run test/membership-directory-cursor.test.ts
go -C sdk/go test -race -count=1 -run '^TestMemberDirectoryCursor$' .
```

The full workspace check passed. Vitest reported 1,991 passes and 156 skips, the uncached Go race suite passed, the package passed independent consumer checks, and Quartz built.

Both SDKs paged the same membership and ownership cases against isolated stores. The observed entries included a logical agent and an owner without a member tuple. A reader with both direct relations appeared once. Pagination continued through an empty page. A role tuple without membership and a sibling workspace member did not appear. An enriched page exposed the allowed name only. A missing profile produced no name field and an empty name remained empty.

The checks rejected a continuation copied to another authorized reader or workspace, changed query fields or page size, tampering, an expired token and a changed policy version. They distinguished graph and profile outages from refusal, rechecked identity and strict SSO before the next page, enforced the managed gate and refused a page when audit finalization failed. Removing the reader's field permission preserved plain access. Removing workspace membership prevented both forms. The tests checked profile request counts after refusal and verified that decision attributes carried no profile data.

The portable cursor test opens the same independently encrypted vector in both SDKs. The vector covers the exact expiry, the authenticated scope and decryption during key rotation.

This is local P5 implementation evidence. The OpenFGA checks and mutation controls used the real pinned service. ZITADEL responses, the identity and workspace storage ports, and durable audit receipts were simulated to exercise the SDK contract. The run used separate isolated stores, and it did not establish a live mixed-SDK continuation experiment, live ZITADEL qualification, durable PostgreSQL audit persistence for these pages or deployed Railway verification.
