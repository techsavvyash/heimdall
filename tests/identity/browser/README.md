# Identity browser qualification

From the repository root, use Node 24, pnpm 12.10.1, Go 1.24 or newer, a running
Docker engine and OpenSSL. The test starts disposable pinned ZITADEL, OpenFGA
and PostgreSQL services. It activates a fresh managed SDK database through the
identity lab before starting the two public SDK workers.

```sh
nvm use
pnpm install --frozen-lockfile
pnpm exec playwright install --only-shell chromium
pnpm run build
node tests/identity/browser/probe.mjs
```

For a Linux CI runner that lacks Chromium's system libraries, use
`pnpm exec playwright install --with-deps --only-shell chromium`.

- **I1** Chromium submits the product's own password and cancel forms. A real
  authorization code reaches the exact registered callback. Both processes
  exercise denial for wrong state and client, replay, cancellation and an
  expired durable login step. Every refusal preserves the session counts.
- **I7** The product exposes only password on a fresh browser. Direct SDK
  requests for disabled enrollment, recovery and SMS fail. The test inspects
  the issuer directory, managed database and authorization graph for side
  effects. It also runs verified email registration and password recovery.
- **I8** Native and CLI have separate public client registrations and distinct
  loopback listeners and session families. A device generates a fresh verifier
  and supplies the S256 challenge before the system browser opens. The SDK and
  issuer each refuse a wrong verifier. The local storage adapter accepts only a
  bounded opaque handle in a private file. The test checks that the verifier
  and handle stay outside browser traffic and storage. Real provider refresh
  rotates the server-side material. A concurrent logout closes the family and
  the sibling client still authenticates.

Chromium runs headless for CI. The device adapter tests the same boundary on a
local filesystem with private permissions. Mobile OS keychain integration is a
product responsibility. The issuer's disposable administrative return-code API
supplies genuine verification and reset codes without an email delivery service.
This covers code verification and password changes in both SDKs. SMS delivery,
strict tenant SSO and hosted deployment have their own qualification scope.
