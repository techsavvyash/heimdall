package agents

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"strings"
	"testing"

	_ "github.com/lib/pq"
	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

func TestConfirmIssuingAgent(t *testing.T) {
	active := issuingAgentBinding{
		registeredMachine: registeredMachine{ProviderSubject: "machine", KeyID: "key"},
		FamilyID:          "family", ExecutionDigest: strings.Repeat("a", 64), Revision: 1,
	}
	changed := active
	changed.ExecutionDigest = strings.Repeat("b", 64)
	for _, tc := range []struct {
		name        string
		fresh       *issuingAgentBinding
		providerErr error
		wantActive  bool
		wantErr     error
		wantReads   int
	}{
		{"current", &active, nil, true, nil, 2},
		{"retired during provider read", nil, nil, false, nil, 2},
		{"changed during provider read", &changed, nil, false, nil, 2},
		{"removed provider key", nil, contract.ErrUnauthenticated, false, nil, 1},
		{"unavailable provider", nil, contract.ErrUnavailable, false, contract.ErrUnavailable, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			reads := 0
			ok, err := confirmIssuingAgent(t.Context(), func(context.Context) (*issuingAgentBinding, error) {
				reads++
				if reads == 1 {
					return &active, nil
				}
				return tc.fresh, nil
			}, func(_ context.Context, subject, key string) (int64, error) {
				if subject != "machine" || key != "key" {
					t.Fatal("provider lookup used a different registration")
				}
				return 0, tc.providerErr
			})
			if ok != tc.wantActive || !errors.Is(err, tc.wantErr) || reads != tc.wantReads {
				t.Fatalf("active %v error %v reads %d", ok, err, reads)
			}
		})
	}
}

func TestPostgresIssuingAgentBinding(t *testing.T) {
	dsn := os.Getenv("HEIMDALL_TEST_ISSUING_AGENT_DB")
	if dsn == "" {
		t.Skip("disposable issuing-agent PostgreSQL not configured")
	}
	db, err := sql.Open("postgres", dsn)
	if err != nil {
		t.Fatal("open PostgreSQL")
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	for _, barrier := range []string{"credential", "client", "family", "execution"} {
		t.Run(barrier, func(t *testing.T) {
			scope := Scope{ProductID: fmt.Sprintf("agent-life-%d-%s", os.Getpid(), barrier), Environment: "test", Issuer: "https://issuer.example"}
			subject := "heimdall_agent_" + strings.Repeat("1", 32)
			machine := fmt.Sprintf("machine-%d-%s", os.Getpid(), barrier)
			const scopeSQL = "sha256(convert_to(jsonb_build_array($1::text,$2::text,$3::text)::text,'UTF8'))"
			prefix := []any{scope.ProductID, scope.Environment, scope.Issuer}
			seed := []string{
				"INSERT INTO heimdall_bindings.epochs(scope) VALUES (" + scopeSQL + ")",
				"INSERT INTO heimdall_bindings.slots VALUES (" + scopeSQL + ", 'slot', $4, 'tool', 'product', 'machine', 'key', false)",
				"INSERT INTO heimdall_agents.agents(scope, subject) VALUES (" + scopeSQL + ", $4)",
				"INSERT INTO heimdall_agents.credentials(scope,credential_id,agent_subject,provider_issuer,provider_organization,provider_subject,workload_id) " +
					"VALUES (" + scopeSQL + ", 'slot', $4, $3, 'organization', $5, 'workload')",
				"INSERT INTO heimdall_bindings.families(scope,family_id,handle,client_id,audience,kind,principal,slot_id,execution_id,epoch,issued_at,expires_at,access_until) " +
					"VALUES (" + scopeSQL + ", 'family',repeat('a',64),'tool','product','agent',$4,'slot','task',0,1,9007199254740991,9007199254740991)",
				"INSERT INTO heimdall_agents.families VALUES (" + scopeSQL + ", 'family',repeat('b',64))",
			}
			for i, query := range seed {
				args := prefix
				if strings.Contains(query, "$4") {
					args = append(args, subject)
				}
				if strings.Contains(query, "$5") {
					args = append(args, machine)
				}
				if _, err := db.ExecContext(t.Context(), query, args...); err != nil {
					t.Fatalf("seed synthetic binding record %d: %v", i, err)
				}
			}
			s := &store{db: db, scope: scope, organizationID: "organization"}
			lookup := func(ctx context.Context) (*issuingAgentBinding, error) {
				return s.issuingAgent(ctx, subject, "tool", "product", "task")
			}
			if row, err := s.issuingAgent(t.Context(), subject, "other-client", "product", "task"); err != nil || row != nil {
				t.Fatalf("different client resolved issuing authority: %v", err)
			}
			if row, err := s.issuingAgent(t.Context(), subject, "tool", "wrong-audience", "task"); err != nil || row != nil {
				t.Fatalf("different audience resolved issuing authority: %v", err)
			}
			if row, err := lookup(t.Context()); err != nil || row == nil {
				t.Fatalf("active binding was not found: %v", err)
			}
			target := map[string]string{"credential": "slot", "client": "tool", "family": "family", "execution": "task"}[barrier]
			ok, err := confirmIssuingAgent(t.Context(), lookup, func(ctx context.Context, _, _ string) (int64, error) {
				_, err := db.ExecContext(ctx,
					"INSERT INTO heimdall_bindings.barriers(scope,kind,target,epoch,generation) VALUES ("+scopeSQL+",$4,$5,1,1)",
					append(prefix, barrier, target)...,
				)
				return 0, err
			})
			if ok || err != nil {
				t.Fatalf("revoked issuing binding returned %v, %v", ok, err)
			}
			agent, err := load[struct{ Active bool }](t.Context(), s, fields{"op": "isActive", "agentSubject": subject})
			if err != nil || !agent.Active {
				t.Fatalf("binding cutoff also disabled the logical agent: %v", err)
			}
		})
	}
}
