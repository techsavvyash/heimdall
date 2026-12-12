// The worker exposes the internal binding test protocol on private stdin/stdout.
package main

import (
	"bufio"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"unicode/utf8"

	_ "github.com/lib/pq"
	"github.com/techsavvyash/heimdall/sdk/go/internal/binding"
	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

type message struct {
	Scope   binding.Scope   `json:"scope"`
	Request json.RawMessage `json:"request"`
}

type request struct {
	Op            string                      `json:"op"`
	Flow          json.RawMessage             `json:"flow"`
	Handle        json.RawMessage             `json:"handle"`
	Attempt       json.RawMessage             `json:"attempt"`
	Evidence      json.RawMessage             `json:"evidence"`
	ExpiresAt     int64                       `json:"expiresAt"`
	RefreshDigest json.RawMessage             `json:"refreshDigest"`
	CredentialID  json.RawMessage             `json:"credentialId"`
	ExecutionID   json.RawMessage             `json:"executionId"`
	Actor         string                      `json:"actor"`
	OperationID   string                      `json:"operationId"`
	AgentID       string                      `json:"agentId"`
	PreviousID    string                      `json:"previousId"`
	Registration  binding.MachineRegistration `json:"registration"`
	TargetType    binding.Target              `json:"targetType"`
	TargetID      string                      `json:"targetId"`
}

type reply struct {
	OK          any           `json:"ok,omitempty"`
	Error       contract.Code `json:"error,omitempty"`
	OperationID string        `json:"operationId,omitempty"`
}

func stringInput(raw json.RawMessage) string {
	var value string
	if json.Unmarshal(raw, &value) != nil {
		return ""
	}
	return value
}

func evidenceInput(raw json.RawMessage) (binding.Evidence, error) {
	var evidence binding.Evidence
	if json.Unmarshal(raw, &evidence) != nil {
		return binding.Evidence{}, contract.ErrUnauthenticated
	}
	return evidence, nil
}

func (in request) execution() *binding.ExecutionBinding {
	if in.CredentialID == nil && in.ExecutionID == nil {
		return nil
	}
	return &binding.ExecutionBinding{
		CredentialID: stringInput(in.CredentialID),
		ExecutionID:  stringInput(in.ExecutionID),
	}
}

func run(ctx context.Context, store *binding.Store, scope binding.Scope, in request) (any, error) {
	switch in.Op {
	case "begin":
		return store.Begin(ctx, scope, in.execution())
	case "issue":
		return issue(ctx, store, scope, in)
	case "verify":
		return store.Verify(ctx, scope, stringInput(in.Handle), in.execution())
	case "reserve":
		return store.Reserve(ctx, scope, stringInput(in.Handle))
	case "finish":
		evidence, err := evidenceInput(in.Evidence)
		if err != nil {
			return nil, err
		}
		return store.Finish(ctx, scope, binding.FinishRefresh{
			Handle: stringInput(in.Handle), Attempt: stringInput(in.Attempt),
			Evidence: evidence, RefreshDigest: stringInput(in.RefreshDigest),
		})
	case "bind", "rotate":
		credential := binding.BindCredential{
			Management:   binding.Management{Actor: in.Actor, OperationID: in.OperationID},
			AgentID:      in.AgentID,
			CredentialID: stringInput(in.CredentialID),
			Registration: in.Registration,
		}
		if in.Op == "rotate" {
			return store.Rotate(ctx, scope, binding.RotateCredential{
				BindCredential: credential, PreviousID: in.PreviousID,
			})
		}
		return store.Bind(ctx, scope, credential)
	case "revoke":
		return store.Revoke(ctx, scope, binding.RevokeBinding{
			Management: binding.Management{Actor: in.Actor, OperationID: in.OperationID},
			TargetType: in.TargetType,
			TargetID:   in.TargetID,
		})
	default:
		return nil, contract.ErrInvalidArgument
	}
}

func issue(ctx context.Context, store *binding.Store, scope binding.Scope, in request) (binding.IssuedFamily, error) {
	evidence, err := evidenceInput(in.Evidence)
	if err != nil {
		return binding.IssuedFamily{}, err
	}
	flow := stringInput(in.Flow)
	switch evidence.Kind {
	case binding.HumanEvidence:
		if in.CredentialID != nil || in.ExecutionID != nil {
			return binding.IssuedFamily{}, contract.ErrUnauthenticated
		}
		var refreshDigest *string
		if in.RefreshDigest != nil {
			value := stringInput(in.RefreshDigest)
			refreshDigest = &value
		}
		return store.IssueHuman(ctx, scope, binding.HumanIssue{
			Flow: flow, Evidence: evidence, ExpiresAt: in.ExpiresAt, RefreshDigest: refreshDigest,
		})
	case binding.MachineEvidence:
		if in.RefreshDigest != nil {
			return binding.IssuedFamily{}, contract.ErrUnauthenticated
		}
		return store.IssueMachine(ctx, scope, binding.MachineIssue{
			Flow: flow, Evidence: evidence, ExpiresAt: in.ExpiresAt,
			CredentialID: stringInput(in.CredentialID), ExecutionID: stringInput(in.ExecutionID),
		})
	default:
		return binding.IssuedFamily{}, contract.ErrUnauthenticated
	}
}

func respond(ctx context.Context, store *binding.Store, input []byte) reply {
	var envelope message
	var in request
	if !utf8.Valid(input) || json.Unmarshal(input, &envelope) != nil ||
		json.Unmarshal(envelope.Request, &in) != nil {
		return reply{Error: contract.InvalidArgument}
	}
	value, err := run(ctx, store, envelope.Scope, in)
	if err == nil {
		return reply{OK: value}
	}
	var refusal *contract.Error
	if !errors.As(err, &refusal) {
		return reply{Error: contract.Unavailable}
	}
	return reply{Error: refusal.Code, OperationID: refusal.OperationID}
}

func main() {
	dsn := os.Getenv("HEIMDALL_BINDING_DATABASE_URL")
	if dsn == "" {
		fmt.Fprintln(os.Stderr, "The binding worker requires a disposable database URL.")
		os.Exit(1)
	}
	db, err := sql.Open("postgres", dsn)
	if err != nil {
		fmt.Fprintln(os.Stderr, "The binding worker could not open its database.")
		os.Exit(1)
	}
	defer db.Close()
	store, err := binding.NewStore(db)
	if err != nil {
		fmt.Fprintln(os.Stderr, "The binding worker could not initialize its store.")
		os.Exit(1)
	}

	scanner := bufio.NewScanner(os.Stdin)
	encoder := json.NewEncoder(os.Stdout)
	for scanner.Scan() {
		if err = encoder.Encode(respond(context.Background(), store, scanner.Bytes())); err != nil {
			os.Exit(1)
		}
	}
	if scanner.Err() != nil {
		fmt.Fprintln(os.Stderr, "The binding worker could not read its input.")
		os.Exit(1)
	}
}
