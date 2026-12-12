package main

import (
	"bufio"
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"strings"
	"time"

	_ "github.com/lib/pq"
	"github.com/techsavvyash/heimdall/sdk/go/internal/binding"
	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
	"github.com/techsavvyash/heimdall/sdk/go/internal/identity"
	internalpostgres "github.com/techsavvyash/heimdall/sdk/go/internal/postgres"
	"github.com/techsavvyash/heimdall/sdk/go/internal/sessionsv06"
	"github.com/techsavvyash/heimdall/sdk/go/postgres"
	"github.com/techsavvyash/heimdall/sdk/go/provisioning"
)

type command struct {
	Op          string
	Deployment  sessionsv06.Deployment
	ClientID    string
	Issue       sessionsv06.Issue
	Use         sessionsv06.Use
	Execution   *binding.ExecutionBinding
	Actor       sessionsv06.Actor
	Target      string
	OperationID string
	Revision    string
	Page        sessionsv06.PageQuery
	Key         string
	Credential  binding.RotateCredential
}

type fixtureFile struct {
	Deployment sessionsv06.Deployment
	Clients    map[string]sessionsv06.ClientLimits
	Workspace  sessionsv06.WorkspacePolicy
}

type issuer struct {
	address string
	client  *http.Client
}

func (i issuer) fetch(ctx context.Context, path string, payload any, out any) error {
	raw, err := json.Marshal(payload)
	if err != nil {
		return contract.ErrUnavailable
	}
	req, err := http.NewRequestWithContext(ctx, "POST", i.address+path, bytes.NewReader(raw))
	if err != nil {
		return contract.ErrUnavailable
	}
	req.Header.Set("Content-Type", "application/json")
	response, err := i.client.Do(req)
	if err != nil {
		return contract.ErrUnavailable
	}
	defer response.Body.Close()
	if response.StatusCode == 401 {
		return contract.ErrUnauthenticated
	}
	if response.StatusCode != 200 || json.NewDecoder(response.Body).Decode(out) != nil {
		return contract.ErrUnavailable
	}
	return nil
}

func dispatch(ctx context.Context, db *sql.DB, provider issuer, f fixtureFile, c command) (any, error) {
	scope := c.Deployment
	if scope.ProductID == "" {
		scope = f.Deployment
	}
	bound := binding.Scope{
		ProductID: scope.ProductID, Environment: scope.Environment,
		Issuer: scope.Issuer, Audience: scope.Audience, ClientID: c.ClientID,
	}
	cipher, err := contract.NewRecordCipher(c.Key, map[string][]byte{
		"initial": bytes.Repeat([]byte{23}, 32), "successor": bytes.Repeat([]byte{77}, 32),
	})
	if err != nil {
		return nil, err
	}
	f.Workspace.Resolve = func(ctx context.Context, scope binding.Scope, workspace string) (*sessionsv06.WorkspaceRule, error) {
		var rule *sessionsv06.WorkspaceRule
		err := provider.fetch(ctx, "/policy", struct {
			binding.Scope
			WorkspaceID string `json:"workspaceId"`
		}{scope, workspace}, &rule)
		return rule, err
	}
	runtime, err := sessionsv06.New(db, scope, sessionsv06.Options{
		Clients: f.Clients, Workspace: &f.Workspace, Cipher: cipher,
		VerifyAccess: func(ctx context.Context, scope binding.Scope, token string) (sessionsv06.LiveAccess, error) {
			var result sessionsv06.LiveAccess
			err := provider.fetch(ctx, "/verify", map[string]any{"scope": scope, "token": token}, &result)
			return result, err
		},
		ExchangeRefresh: func(ctx context.Context, scope binding.Scope, token string, capture sessionsv06.CaptureRefresh) (sessionsv06.RefreshedTokens, error) {
			var result sessionsv06.RefreshedTokens
			err := provider.fetch(ctx, "/refresh", map[string]any{"scope": scope, "token": token}, &result)
			if err == nil {
				err = capture(ctx, result.Tokens)
			}
			return result, err
		},
		RevokeRefresh: func(ctx context.Context, scope binding.Scope, token string) error {
			var result any
			return provider.fetch(ctx, "/revoke", map[string]any{"scope": scope, "token": token}, &result)
		},
		AuthorizeManagement: func(_ context.Context, _ sessionsv06.Deployment, actor sessionsv06.Actor, _ sessionsv06.ManagementRequest) (bool, error) {
			return actor.Principal == "operator", nil
		},
	})
	if err != nil {
		return nil, err
	}
	switch c.Op {
	case "begin":
		return runtime.Begin(ctx, c.ClientID, c.Execution)
	case "issue":
		return runtime.Issue(ctx, c.ClientID, c.Issue)
	case "use":
		result, err := runtime.Use(ctx, c.ClientID, c.Use)
		if err != nil {
			return nil, err
		}
		return map[string]any{"family": result.Family, "subject": result.Live.Subject, "hasEnterpriseEvidence": result.EnterpriseEvidence != nil}, nil
	case "check":
		return runtime.Check(ctx, c.ClientID, c.Use)
	case "refresh":
		return runtime.Refresh(ctx, c.ClientID, c.Use)
	case "list":
		return runtime.List(ctx, c.Actor, c.Target, c.Page)
	case "revoke":
		return runtime.Revoke(ctx, c.Actor, c.Target, c.OperationID)
	case "revokeAll":
		return runtime.RevokeAll(ctx, c.Actor, c.Target, c.OperationID)
	case "revokeByClient":
		return runtime.RevokeByClient(ctx, c.Actor, c.Target, c.OperationID)
	case "cleanupOperation":
		return runtime.CleanupOperation(ctx, c.OperationID), nil
	case "retryProviderCleanup":
		return runtime.RetryProviderCleanup(ctx, c.Actor, c.ClientID)
	case "observeIdentityInactive", "readIdentityDenial":
		records, err := internalpostgres.NewBoundIdentityRecords(db, scope.ProductID, scope.Environment)
		if err != nil {
			return nil, err
		}
		if c.Op == "readIdentityDenial" {
			denied, err := records.IsIdentityDenied(ctx, scope.Issuer, c.Target)
			return map[string]bool{"denied": denied}, err
		}
		gate, err := records.IdentityGate(scope.ProductID, scope.Environment)
		if err != nil {
			return nil, err
		}
		return map[string]any{}, gate.Invalidate(ctx, identity.Negative{
			Identity: identity.Identity{Issuer: scope.Issuer, Subject: c.Target},
			Context:  "bearer", TokenDigest: strings.Repeat("a", 64), Reason: "identity_inactive",
		})
	case "observeDirectory", "prepareDirectoryReactivation", "releaseDirectoryReactivation":
		return directoryCommand(ctx, db, scope, c)
	case "bind", "rotate":
		store, err := binding.NewStore(db)
		if err != nil {
			return nil, err
		}
		if c.Op == "bind" {
			return store.Bind(ctx, bound, c.Credential.BindCredential)
		}
		return store.Rotate(ctx, bound, c.Credential)
	default:
		return nil, contract.ErrInvalidArgument
	}
}

func directoryCommand(ctx context.Context, db *sql.DB, scope sessionsv06.Deployment, c command) (any, error) {
	options := provisioning.DirectoryReaderOptions{Issuer: scope.Issuer, OrganizationID: "org", Token: "test-directory", TransportProfile: "loopback"}
	switch c.Op {
	case "observeDirectory":
		observe, err := postgres.NewDirectoryDeactivation(db, scope.ProductID, scope.Environment, options)
		if err != nil {
			return nil, err
		}
		result, err := observe(ctx, c.Target)
		return map[string]string{"state": result.State}, err
	case "prepareDirectoryReactivation":
		prepare, err := postgres.NewDirectoryReactivation(db, scope.ProductID, scope.Environment, options)
		if err != nil {
			return nil, err
		}
		return prepare(ctx, c.Target, c.Revision)
	case "releaseDirectoryReactivation":
		release, err := postgres.NewDirectoryReactivationRelease(db, scope.ProductID, scope.Environment, options)
		if err != nil {
			return nil, err
		}
		return map[string]any{}, release(ctx, c.Target, c.Revision, nil)
	default:
		return nil, contract.ErrInvalidArgument
	}
}

func main() {
	raw, err := os.ReadFile(os.Getenv("HEIMDALL_SESSION_TEST_FIXTURE"))
	if err != nil {
		os.Exit(1)
	}
	var fixture fixtureFile
	if json.Unmarshal(raw, &fixture) != nil {
		os.Exit(1)
	}
	db, err := sql.Open("postgres", os.Getenv("HEIMDALL_SESSION_TEST_DB"))
	if err != nil {
		os.Exit(1)
	}
	defer db.Close()
	provider := issuer{address: os.Getenv("HEIMDALL_SESSION_TEST_ISSUER"), client: &http.Client{Timeout: 6 * time.Second}}
	scanner := bufio.NewScanner(os.Stdin)
	scanner.Buffer(make([]byte, 65536), 1<<20)
	encoder := json.NewEncoder(os.Stdout)
	for scanner.Scan() {
		var request command
		if json.Unmarshal(scanner.Bytes(), &request) != nil {
			_ = encoder.Encode(map[string]any{"error": "invalid_argument"})
			continue
		}
		if request.Key == "" {
			request.Key = "initial"
		}
		if request.ClientID == "" {
			request.ClientID = "mobile"
		}
		ctx, cancel := context.WithTimeout(context.Background(), 7*time.Second)
		result, err := dispatch(ctx, db, provider, fixture, request)
		cancel()
		var reauth sessionsv06.ReauthenticationRequired
		var denied *contract.Error
		switch {
		case err == nil:
			_ = encoder.Encode(map[string]any{"ok": result})
		case errors.As(err, &reauth):
			_ = encoder.Encode(map[string]any{"error": "reauth_required"})
		case errors.As(err, &denied):
			_ = encoder.Encode(map[string]any{"error": denied.Code})
		default:
			_ = encoder.Encode(map[string]any{"error": "unavailable"})
		}
	}
}
