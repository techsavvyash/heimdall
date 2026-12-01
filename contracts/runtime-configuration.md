# Internal deployment configuration loader

TypeScript parseDeployment and Go configuration.Parse accept trusted operator
configuration and manifest JSON, limited to one MiB each. They have no filesystem
or network dependencies. They enforce the config/manifest structures, required
and unknown fields, numeric/string/collection bounds, uniqueness, transport
profiles and strict endpoint rules before invoking semantic manifest validation
and the deterministic model compiler. Caller-supplied credentials do not belong
in either JSON document; unsupported secret fields are rejected with redacted
invalid_argument errors.

The shared schema fixtures remain the structural conformance baseline.
configuration-v1.json adds product/version/client/profile binding, unknown
permissions/roles, owner delegation, collection boundaries, Unicode lengths and
mutation-isolation cases. Runtime endpoint validation is deliberately stricter
than the JSON schema's basic URL pattern. No endpoint is inferred from a token,
request parameter, tenant name or unverified metadata.

JSON integer spellings such as 1e0 are accepted consistently. Go canonicalizes
validated JSON values before decoding typed integer fields. Both SDKs reject
malformed Unicode rather than repairing it into another identifier; Go shares
this check with the identity verifier. As with ordinary JSON decoding, duplicate
object keys use the last occurrence. Configuration is trusted operator input,
not an untrusted request format.

A valid result contains configuration, the bound manifest and the full compiled
model/hash/role/permission mappings. TypeScript recursively freezes the snapshot.
Go keeps its binding private and returns value copies or detached map/slice
copies; modifying an accessor result cannot mutate the captured deployment.
Canonical JSON field tags preserve config/manifest spelling on Go round trips.

This is structural and local policy validation, not remote readiness. The caller
must still verify the exact store/model with the pinned-model guard, validate
storage readiness, configure credential loaders and durable audit, and build the
identity/session runtime. Matching policy definitions do not prove that an
operator selected the intended external product/project/store when two products
share the same policy. Provisioning/configuration remains the trusted binding
for those external IDs. The loader performs no remote writes and does not expose
public authentication, authorization, login or session APIs by itself.

Audience validation is shared with the token-verifier construction boundary: both
accept 1–2048 Unicode code points without normalization, rather than imposing a
stricter byte limit after configuration loading. audience-boundaries.json supplies
signed public test vectors for accepted ASCII/Unicode limits and wrong-audience
rejection; its private signing key is not retained.

## Private OpenFGA HTTP

HTTPS is the default. For an operator-controlled private network, you may authorize plain HTTP for exactly one OpenFGA origin in runtime configuration:

```json
{
  "openfga": {
    "url": "http://openfga.internal:8080",
    "storeId": "configured-store-id",
    "modelId": "configured-model-id",
    "privateHttpOrigin": "http://openfga.internal:8080"
  }
}
```

Use an HTTP origin with no path, query, fragment, credentials, or wildcard. The configured URL must equal that exact string, with an optional trailing slash. Explicit and omitted port spellings are distinct. TypeScript and Go connect directly, bypassing environment HTTP proxies, and reject redirects without forwarding the preshared key. The same scoped opt-in applies to runtime checks, setup, and operator routines that access OpenFGA. New setup plans use `openfgaPrivateHttpOrigin` in TypeScript and `OpenFGAPrivateHTTPOrigin` in Go. Plans that omit it retain their original setup journal fingerprint.

The origin setting is a trust decision, not a route attestation. The operator must control where the hostname resolves and use an isolated network appropriate for carrying credentials. Keep the OpenFGA key enabled. ZITADEL issuer/discovery, token endpoints, OAuth redirect URIs, cookies, and unrelated HTTP clients remain subject to their own transport rules. This setting does not affect membership or grant authority.
