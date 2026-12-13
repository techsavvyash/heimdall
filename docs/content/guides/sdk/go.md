---
title: Go
---

Use Go 1.24 or newer. Install the SDK in the module that serves your application.

```sh
go get github.com/techsavvyash/heimdall/sdk/go@v0.6.0
```

## Create the client

Use the [Documents manifest and web configuration](sdk/index). Pass an open `*sql.DB` with the runtime grants. Supply the session keys and credential callbacks from your backend. The web client ID and redirect URI must match the registration.

```go
package documents

import (
    "context"
    "database/sql"

    heimdall "github.com/techsavvyash/heimdall/sdk/go"
    "github.com/techsavvyash/heimdall/sdk/go/postgres"
)

func Start(ctx context.Context, db *sql.DB, config, manifest []byte,
    keys *postgres.BoundSessionKeys, credentials heimdall.Credentials,
    loginCredential func(context.Context) (string, error),
    clientID, redirectURI, apiAudience string,
) (*heimdall.Client, error) {
    storage, err := postgres.NewManagedStorage(db, postgres.StorageOptions{
        ProductID: "documents", Environment: "production",
        AuditSinks: []string{"siem"}, BoundSessions: keys,
    })
    if err != nil {
        return nil, err
    }
    return heimdall.New(ctx, config, manifest, heimdall.Options{
        Storage: storage, PolicyVersion: "documents-v1", Credentials: credentials,
        Identity: &heimdall.IdentityOptions{
            Clients: []heimdall.SignInClient{{
                ClientID: clientID, Profile: "browser", RedirectURI: redirectURI,
            }},
            LoginCredential: loginCredential, ZitadelAPIAudience: apiAudience,
            Policy: func(context.Context, heimdall.SignInScope) (heimdall.SignInPolicy, error) {
                return heimdall.SignInPolicy{
                    Revision: "documents-v1", Methods: []heimdall.SignInMethod{"password"},
                    Enrollment: heimdall.EnrollmentPolicy{Kind: "public"},
                }, nil
            },
        },
        ClientPolicies: []heimdall.ClientPolicy{{
            ClientID: clientID, Principals: []string{"human"},
            Modes: []string{"independent"}, AllGranted: true,
            Administration: []string{"sessions.revoke"},
        }},
    })
}
```

Supply `ClientSecret` and `OpenFGAKey` through `heimdall.Credentials`. Match `siem` to your [audit destination](operations/audit). Keep the client and pool available across requests. `AllGranted` lets the web client use permissions its caller already has.

## Protect a request

Use `r.Context()` from the incoming request. Pair the registered client ID from your server configuration with the handle issued by the [browser callback](identity/browser). Add this function to the same file.

```go
func Publish(ctx context.Context, auth *heimdall.Client,
    clientID, handle, workspaceID string,
    save func(context.Context, string) error,
) error {
    actor, err := auth.Authenticate(ctx, heimdall.SessionCredential{
        ClientID: clientID, Handle: handle,
    }, heimdall.AuthenticateOptions{Activity: true})
    if err != nil {
        return err
    }
    if err := auth.Tenant(workspaceID).Require(ctx, actor, "document.publish"); err != nil {
        return err
    }
    return save(ctx, workspaceID)
}
```

A reader receives a denial before the write. Keep the workspace predicate in `save` and distinguish [permission errors from unavailable dependencies](access/index).

[Complete Go example](https://github.com/techsavvyash/heimdall/tree/sdk/go/v0.6.0/examples/support/cmd/documents) · [Test this service](sdk/testing)
