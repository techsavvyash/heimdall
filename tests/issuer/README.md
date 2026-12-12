# Disposable issuer laboratory

Run from the repository root with Docker available locally and Node 24 selected.

```sh
nvm use
pnpm install --frozen-lockfile
node tests/issuer/probe.mjs
```

The probe reads [repository image pins](../../deploy/verification/versions.json) and
runs the same checks on two freshly bootstrapped databases. PostgreSQL runs in
memory on a private Docker network without a published port. ZITADEL publishes
only on loopback. The probe generates all credentials, uses separate
administrator and Login API credentials, and removes the temporary credential
files, containers and network. The second run deliberately fails after the
checks and verifies cleanup before accepting the failure. Successful output
contains only versions, statuses, field names and flags.

## Observations on December 12, 2026

Node 24.13.1, Docker CLI 28.1.1, Docker Engine 24.0.2, pinned ZITADEL 4.19.4 and
pinned PostgreSQL 17.11. Both clean runs passed, including cleanup after success
and after an injected failure.

| Case                                | Observed behavior                                                                                                                                                                                                                                                                                                                                     |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Same-project web and native clients | Both completed S256. Signed claims and introspection tied each issued token to the expected subject, shared project audience and registration. The provider rejected wrong clients in both directions, wrong verifiers, wrong callback URIs, authorization-code reuse and refresh-token reuse. Both clients rotated refresh tokens.                   |
| Provider session deletion           | Both previously refreshed access tokens became inactive. Both latest refresh tokens still minted active access. The independent subject's issued access and refresh continued to work. The introspection response omitted the session ID.                                                                                                             |
| Machine assertion binding           | Three keys across two machine subjects produced active tokens for the intended project. The provider rejected an unrelated project, a mismatched signing key, and a swapped subject. Repeating the same signed assertion produced another active access token. No issued access token or introspection response exposed the assertion signing key ID. |
| Machine key deletion                | The first grant after deletion returned HTTP 400 in one run and HTTP 200 in the other. Both reached `invalid_grant` within the five-second check window. Previously minted access tokens, including the one issued after deletion, stayed active. The remaining key on the same machine could still issue.                                            |
| Machine account disablement         | Access tokens from both keys on the disabled subject became inactive and new issuance failed. The second machine's old access and new issuance continued to work.                                                                                                                                                                                     |

The lab exercises provider behavior via a local HTTP driver. Device redirects,
browser UI, secure storage, SDK-bound login and credential revocation, strict
enterprise federation and Railway runtime checks remain separate. See the
[provider contract](../../docs/content/review/contracts/provider-trial.md) and
[qualification scenarios](../../docs/content/review/delivery/scenarios.md).
