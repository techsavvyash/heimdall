package main

import (
	"bufio"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"os"
	"time"

	_ "github.com/lib/pq"
	h "github.com/techsavvyash/heimdall/sdk/go"
	"github.com/techsavvyash/heimdall/sdk/go/postgres"
)

const policyVersion = "identity-v1"

type request struct {
	Op, Raw, Workspace, Key string
	Options                 struct {
		Config, Manifest                   json.RawMessage
		ClientSecret, OpenFGAKey, Operator string
	}
}

type record = map[string]any

func run(ctx context.Context, db *sql.DB, q request) (record, error) {
	o := q.Options
	var scope struct{ Issuer, ProductID, Environment string }
	if err := json.Unmarshal(o.Config, &scope); err != nil {
		return nil, h.ErrInvalidArgument
	}
	storage, err := postgres.NewManagedStorage(db, postgres.StorageOptions{
		ProductID: scope.ProductID, Environment: scope.Environment, AuditSinks: []string{"siem"},
	})
	if err != nil {
		return nil, err
	}
	if q.Op == "ready" {
		return record{"ready": true}, storage.Ready(ctx)
	}
	var freshness int64
	app, err := h.New(ctx, o.Config, o.Manifest, h.Options{
		Storage: storage, PolicyVersion: policyVersion, IdentityFreshnessMs: &freshness,
		Credentials: h.Credentials{
			ClientSecret: func(context.Context) (string, error) { return o.ClientSecret, nil },
			OpenFGAKey:   func(context.Context) (string, error) { return o.OpenFGAKey, nil },
		},
		AuthorizeWorkspaceCreation: func(_ context.Context, actor *h.Principal, _ string) (bool, error) {
			return actor.Identity().Subject == o.Operator, nil
		},
	})
	if err != nil {
		return nil, err
	}
	actor, err := app.Tokens().Verify(ctx, q.Raw)
	if err != nil {
		return nil, err
	}
	if actor == nil {
		return nil, h.ErrUnauthenticated
	}
	id := actor.Identity()
	product, environment, policy := actor.Scope()
	if actor.Kind() != "human" || id.Subject != o.Operator || id.Issuer != scope.Issuer ||
		product != scope.ProductID || environment != scope.Environment || policy != policyVersion {
		return nil, h.ErrUnauthenticated
	}
	switch q.Op {
	case "verify":
		return record{"verified": true}, nil
	case "create":
		created, err := app.Onboarding().Create(ctx, actor, h.WorkspaceCreateInput{
			Name: "Upgrade", IdempotencyKey: q.Key,
		})
		return record{"status": created.Status, "operationId": created.OperationID, "workspaceId": created.WorkspaceID}, err
	case "can":
		allowed, err := app.Tenant(q.Workspace).Can(ctx, actor, "invoice.read")
		return record{"allowed": allowed}, err
	default:
		return nil, h.ErrInvalidArgument
	}
}

func main() {
	db, err := sql.Open("postgres", os.Getenv("HEIMDALL_BINDING_DATABASE_URL"))
	if err != nil {
		os.Exit(2)
	}
	defer db.Close()
	db.SetMaxOpenConns(2)
	input := bufio.NewScanner(os.Stdin)
	input.Buffer(make([]byte, 8192), 1<<20)
	output := json.NewEncoder(os.Stdout)
	for input.Scan() {
		var message struct{ Request request }
		if json.Unmarshal(input.Bytes(), &message) != nil {
			os.Exit(2)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 18*time.Second)
		ok, err := run(ctx, db, message.Request)
		cancel()
		reply := record{"ok": ok}
		if err != nil {
			code := "unexpected"
			var domain *h.Error
			if errors.As(err, &domain) {
				code = string(domain.Code)
			}
			reply = record{"error": code}
		}
		if output.Encode(reply) != nil {
			os.Exit(2)
		}
	}
	if input.Err() != nil {
		os.Exit(2)
	}
}
