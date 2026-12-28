# Heimdall SDK changelog

TypeScript and Go share a release version. Each entry applies to both SDKs unless it names one language.

## 0.7.0

### Minor Changes

- Generate S256 PKCE pairs for native and CLI sign-in in Go, TypeScript and Effect. Add an opt-in OAuth resource server for tenant permission checks. It verifies the exact audience and live grant, resolves a product-approved link to a bound session, and enforces the workspace, scopes and existing client policy together. Existing sign-in and session APIs are unchanged. [#103](https://github.com/techsavvyash/heimdall/pull/103)

## 0.6.1

### Patch Changes

- **TypeScript** now shares the application's Effect runtime through a required peer (`>=4.1.4 <4.3.0`). This fixes `yield* Heimdall` failing with TS2345 on Effect 4.2.2. If your package manager does not install required peers, add a compatible `effect` dependency even when using the Promise client. [#100](https://github.com/techsavvyash/heimdall/pull/100)
- **TypeScript and Go** now retry a lookup when ZITADEL briefly returns 404 for a project or application that setup just created. Setup never repeats the create request or saves the client secret twice. [#97](https://github.com/techsavvyash/heimdall/pull/97)

## 0.6.0

- Added agent identities, scoped delegation, instructions and revocation controls.
- Added headless sign-in, workspace membership directories, configurable roles and resource policies.
- Added an Effect entry point for TypeScript and in-memory testing helpers for both SDKs.
- Required immediate revocation and a coordinated database upgrade for existing installations.

[Release notes](https://heimdall.techsavvyash.dev/operations/releases) · [Migration guide](https://heimdall.techsavvyash.dev/operations/upgrade) · [Release files](https://github.com/techsavvyash/heimdall/releases/tag/sdk/go/v0.6.1) · [Earlier releases](https://github.com/techsavvyash/heimdall/releases)
