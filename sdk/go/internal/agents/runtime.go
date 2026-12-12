package agents

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/techsavvyash/heimdall/sdk/go/internal/binding"
	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

type Runtime struct {
	options  Options
	store    *store
	provider *zitadelProvider
}

var (
	domainFormat = regexp.MustCompile(`^[a-z0-9_-]+(\.[a-z0-9_-]+)*$`)
	pathFormat   = regexp.MustCompile(`^[A-Za-z0-9._-]+$`)
)

func freshID() string {
	var random [16]byte
	rand.Read(random[:])
	return hex.EncodeToString(random[:])
}

func inTrustDomain(id, domain string) bool {
	path, ok := strings.CutPrefix(id, "spiffe://"+domain+"/")
	if !ok || len(id) > 2048 {
		return false
	}
	for _, part := range strings.Split(path, "/") {
		if !pathFormat.MatchString(part) || part == "." || part == ".." {
			return false
		}
	}
	return true
}

func trusted[T any](ctx context.Context, call func(context.Context) (T, error)) (T, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	var zero T
	if err := contract.CheckCancellation(ctx); err != nil {
		return zero, err
	}
	value, err := call(ctx)
	if canceled := contract.CheckCancellation(ctx); canceled != nil {
		return zero, canceled
	}
	if err != nil {
		var safe *contract.Error
		if errors.As(err, &safe) {
			return zero, contract.NewError(safe.Code, safe.OperationID)
		}
		return zero, contract.ErrUnavailable
	}
	return value, nil
}

func NewRuntime(ctx context.Context, options Options) (*Runtime, error) {
	scope := options.Scope
	if ctx == nil || options.DB == nil || options.Workload == nil || options.Authorize == nil ||
		len(options.Clients) == 0 {
		return nil, contract.ErrInvalidArgument
	}
	seen := make(map[string]bool, len(options.Clients))
	for _, client := range options.Clients {
		if seen[client] || binding.ValidateScope(binding.Scope{
			ProductID: scope.ProductID, Environment: scope.Environment, Issuer: scope.Issuer,
			Audience: options.Zitadel.Audience, ClientID: client,
		}) != nil {
			return nil, contract.ErrInvalidArgument
		}
		seen[client] = true
	}
	options.Clients = slices.Clone(options.Clients)
	if options.Spiffe != nil {
		spiffe := *options.Spiffe
		if spiffe.Verify == nil || len(spiffe.TrustDomain) > 255 || !domainFormat.MatchString(spiffe.TrustDomain) {
			return nil, contract.ErrInvalidArgument
		}
		options.Spiffe = &spiffe
	}
	provider, err := newZitadelProvider(ctx, scope.Issuer, options.Zitadel)
	if err != nil {
		return nil, err
	}
	store := &store{db: options.DB, scope: scope, organizationID: options.Zitadel.OrganizationID}
	ready, err := load[struct{ Ready bool }](ctx, store, fields{"op": "ready"})
	if err != nil {
		return nil, err
	}
	if !ready.Ready {
		return nil, contract.ErrUnavailable
	}
	return &Runtime{options: options, store: store, provider: provider}, nil
}

func (r *Runtime) validateWorkload(workload WorkloadRegistration) error {
	if !contract.ValidClientID(workload.ClientID) || !slices.Contains(r.options.Clients, workload.ClientID) ||
		workload.Audience != r.options.Zitadel.Audience || !identifier(workload.WorkloadID) {
		return contract.ErrUnauthenticated
	}
	if workload.SpiffeID != "" && (r.options.Spiffe == nil || !inTrustDomain(workload.SpiffeID, r.options.Spiffe.TrustDomain)) {
		return contract.ErrUnauthenticated
	}
	return nil
}

func (r *Runtime) checkSpiffe(ctx context.Context, spiffeID string, evidence any, sender string) error {
	if spiffeID == "" {
		return nil
	}
	proof, err := trusted(ctx, func(bounded context.Context) (SpiffeProof, error) {
		return r.options.Spiffe.Verify(bounded, evidence)
	})
	if err != nil {
		return err
	}
	actual, _ := binding.SecretDigest(proof.SenderBinding)
	if proof.SpiffeID != spiffeID || (sender != "" && actual != sender) {
		return contract.ErrUnauthenticated
	}
	return nil
}

func (r *Runtime) assignment(ctx context.Context, evidence any) (assignment, error) {
	result, err := trusted(ctx, func(bounded context.Context) (WorkloadInvocation, error) {
		return r.options.Workload.Verify(bounded, evidence)
	})
	if err != nil {
		return assignment{}, err
	}
	if err := r.validateWorkload(result.WorkloadRegistration); err != nil {
		return assignment{}, err
	}
	if !identifier(result.WorkspaceID) || !identifier(result.ExecutionID) || !identifier(result.CredentialID) ||
		result.ExpiresAt <= time.Now().UnixMilli() || result.ExpiresAt > maxSafe {
		return assignment{}, contract.ErrUnauthenticated
	}
	switch result.Mode {
	case Independent:
		if result.AuthorityReference != "" {
			return assignment{}, contract.ErrUnauthenticated
		}
	case Delegated, Instructed:
		if !identifier(result.AuthorityReference) {
			return assignment{}, contract.ErrUnauthenticated
		}
	default:
		return assignment{}, contract.ErrUnauthenticated
	}
	sender, err := binding.SecretDigest(result.SenderBinding)
	if err != nil {
		return assignment{}, err
	}
	if err := r.checkSpiffe(ctx, result.SpiffeID, evidence, sender); err != nil {
		return assignment{}, err
	}
	scope := r.options.Scope
	encoded, err := json.Marshal([]any{
		1, scope.ProductID, scope.Environment, scope.Issuer, result.ClientID, result.Audience,
		result.WorkloadID, result.SpiffeID, result.WorkspaceID, result.ExecutionID, result.CredentialID,
		result.Mode, result.AuthorityReference, sender, result.ExpiresAt,
	})
	if err != nil {
		return assignment{}, contract.ErrUnavailable
	}
	result.SenderBinding = ""
	return assignment{WorkloadInvocation: result, senderDigest: sender, executionDigest: digest(string(encoded))}, nil
}

func (r *Runtime) Begin(ctx context.Context, workloadEvidence any) (BeginResult, error) {
	a, err := r.assignment(ctx, workloadEvidence)
	if err != nil {
		return BeginResult{}, err
	}
	port, scope, selected := r.store.bindings(a, "begin", nil)
	flow, err := port.Begin(ctx, scope, selected)
	if err != nil {
		return BeginResult{}, err
	}
	assertionID, err := binding.SecretDigest(flow.Flow)
	return BeginResult{Flow: flow.Flow, AssertionID: assertionID, Issuer: scope.Issuer}, err
}

func (r *Runtime) Issue(ctx context.Context, input IssueInput) (IssueResult, error) {
	a, err := r.assignment(ctx, input.WorkloadEvidence)
	if err != nil {
		return IssueResult{}, err
	}
	flowDigest, err := binding.SecretDigest(input.Flow)
	if err != nil {
		return IssueResult{}, err
	}
	proof, err := readAssertion(input.Assertion, r.options.Scope.Issuer, flowDigest, time.Now())
	if err != nil {
		return IssueResult{}, err
	}
	claim := a.fields("claim")
	claim["flowDigest"] = flowDigest
	claim["assertionDigest"] = proof.ProofID
	claim["assertionSubject"] = proof.Subject
	claim["assertionKey"] = proof.KeyID
	machine, err := load[registeredMachine](ctx, r.store, claim)
	if err != nil {
		return IssueResult{}, err
	}
	if !machine.valid() {
		return IssueResult{}, contract.ErrUnavailable
	}
	keyExpiry, err := r.provider.checkRegistration(ctx, machine.ProviderSubject, machine.KeyID)
	if err != nil {
		return IssueResult{}, err
	}
	evidence, err := r.provider.exchange(ctx, input.Assertion, proof)
	if err != nil {
		return IssueResult{}, err
	}
	expiresAt := min(a.ExpiresAt, evidence.ExpiresAt)
	if keyExpiry > 0 {
		expiresAt = min(expiresAt, keyExpiry)
	}
	port, scope, selected := r.store.bindings(a, "issue", nil)
	family, err := port.IssueMachine(ctx, scope, binding.MachineIssue{
		Flow: input.Flow, Evidence: evidence, ExpiresAt: expiresAt,
		CredentialID: selected.CredentialID, ExecutionID: selected.ExecutionID,
	})
	if err != nil {
		return IssueResult{}, err
	}
	return IssueResult{Handle: family.Handle, ExpiresAt: family.ExpiresAt}, nil
}

func (r *Runtime) verified(ctx context.Context, handle string, a assignment) (*VerifiedAgent, error) {
	var machine registeredMachine
	port, scope, selected := r.store.bindings(a, "verify", func(raw []byte) error {
		if json.Unmarshal(raw, &machine) != nil || !machine.valid() {
			return contract.ErrUnavailable
		}
		return nil
	})
	family, err := port.Verify(ctx, scope, handle, selected)
	if err != nil {
		return nil, err
	}
	if !logicalSubject(family.Principal) || family.Kind != binding.AgentFamily {
		return nil, contract.ErrUnauthenticated
	}
	if _, err := r.provider.checkRegistration(ctx, machine.ProviderSubject, machine.KeyID); err != nil {
		return nil, err
	}
	port, scope, selected = r.store.bindings(a, "verify", nil)
	fresh, err := port.Verify(ctx, scope, handle, selected)
	if err != nil {
		return nil, err
	}
	if fresh.FamilyID != family.FamilyID || fresh.Principal != family.Principal {
		return nil, contract.ErrUnauthenticated
	}
	return &VerifiedAgent{
		WorkloadRegistration: a.WorkloadRegistration, Actor: Actor{Kind: "agent", Issuer: scope.Issuer, Subject: fresh.Principal},
		WorkspaceID: a.WorkspaceID, ExecutionID: a.ExecutionID, CredentialID: a.CredentialID, Mode: a.Mode,
		AuthorityReference: a.AuthorityReference, SenderDigest: a.senderDigest, ExpiresAt: fresh.ExpiresAt,
		owner: r, executionDigest: a.executionDigest,
		verifyAgain: func(ctx context.Context, assignment assignment) (*VerifiedAgent, error) {
			return r.verified(ctx, handle, assignment)
		},
	}, nil
}

func (r *Runtime) Verify(ctx context.Context, input VerifyInput) (*VerifiedAgent, error) {
	a, err := r.assignment(ctx, input.WorkloadEvidence)
	if err != nil {
		return nil, err
	}
	return r.verified(ctx, input.Handle, a)
}

func (r *Runtime) Recheck(ctx context.Context, verified *VerifiedAgent, workloadEvidence any) (*VerifiedAgent, error) {
	if verified == nil || verified.owner != r || verified.verifyAgain == nil {
		return nil, contract.ErrUnauthenticated
	}
	a, err := r.assignment(ctx, workloadEvidence)
	if err != nil {
		return nil, err
	}
	if a.executionDigest != verified.executionDigest {
		return nil, contract.ErrUnauthenticated
	}
	return verified.verifyAgain(ctx, a)
}

func (r *Runtime) IsActive(ctx context.Context, subject string) (bool, error) {
	if !logicalSubject(subject) {
		return false, contract.ErrInvalidArgument
	}
	state, err := load[struct{ Active *bool }](ctx, r.store, fields{"op": "isActive", "agentSubject": subject})
	if err != nil {
		return false, err
	}
	if state.Active == nil {
		return false, contract.ErrUnavailable
	}
	return *state.Active, nil
}
