---
title: Get started
cssclasses: [docs-home]
---

Add sign-in and workspace permissions to your TypeScript or Go backend. You build the screens. Heimdall verifies the caller, checks access and records each decision.

- [Run the demo](demo)
- [Set up your backend](sdk/index)

## Install the SDK

Choose a language below. Both SDKs can use the same deployment.

### TypeScript

Install the [TypeScript package on GitHub](https://github.com/techsavvyash/heimdall/releases/tag/sdk/go/v0.7.0) with Node.js 24 or newer.

```sh
npm install https://github.com/techsavvyash/heimdall/releases/download/sdk/go/v0.7.0/techsavvyash-heimdall-sdk-0.7.0.tgz
```

[TypeScript guide](sdk/typescript) · [Using Effect](sdk/effect)

### Go

Run this in your module with Go 1.24 or newer.

```sh
go get github.com/techsavvyash/heimdall/sdk/go@v0.7.0
```

[Go guide](sdk/go)

## Protect your first action

Imagine a reader and a publisher working on the same document. Both can open it. Only the publisher can publish it.

1. [Configure a product](sdk/index) with a ZITADEL project, an OpenFGA store and PostgreSQL. Declare `document.read` and `document.publish` in its manifest.
2. [Sign the user in](identity/browser). Your backend receives a session handle and authenticates it on each request.
3. [Check the permission](access/permissions) just before the write. Use the same workspace ID for the check and your database query.
4. [Test both outcomes](sdk/testing). Confirm a denied request leaves the document untouched.

## Explore by task

- [Manage sign-in](identity/index) with your own screens, enterprise SSO and SCIM.
- [Protect an OAuth API](identity/oauth) with PKCE, token scopes and workspace permissions.
- [Control access](access/index) with workspace memberships, roles and client limits.
- [Share individual resources](resources/index) and filter what each user can see.
- [Authenticate AI agents](agents/index) and limit what they can do for each task.
- [Operate a deployment](operations/index) with Helm, audit delivery and recovery.

[Upgrade from v0.5](operations/upgrade) · [What changed in v0.7.0](operations/releases) · [Release files and checksums](https://github.com/techsavvyash/heimdall/releases/tag/sdk/go/v0.7.0)
