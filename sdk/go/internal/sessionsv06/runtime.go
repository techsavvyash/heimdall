package sessionsv06

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"slices"
	"time"

	"github.com/techsavvyash/heimdall/sdk/go/internal/binding"
	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

type Runtime struct {
	db           *sql.DB
	deployment   Deployment
	clients      map[string]ClientLimits
	agentClients map[string]struct{}
	workspace    *WorkspacePolicy
	options      Options
	binding      *binding.Store
}

func New(db *sql.DB, deployment Deployment, options Options) (*Runtime, error) {
	if db == nil || options.Cipher == nil || options.VerifyAccess == nil || options.ExchangeRefresh == nil {
		return nil, contract.ErrInvalidArgument
	}
	clients, workspace, err := copyPolicies(options)
	if err != nil {
		return nil, err
	}
	store, err := binding.NewStore(db)
	if err != nil {
		return nil, err
	}
	agentClients := make(map[string]struct{}, len(options.AgentClients))
	runtime := &Runtime{
		db: db, deployment: deployment, clients: clients, agentClients: agentClients,
		workspace: workspace, options: options, binding: store,
	}
	for _, clientID := range options.AgentClients {
		if _, duplicate := agentClients[clientID]; duplicate {
			return nil, contract.ErrInvalidArgument
		}
		if err := binding.ValidateScope(runtime.bindingScope(clientID)); err != nil {
			return nil, err
		}
		agentClients[clientID] = struct{}{}
	}
	for clientID := range clients {
		if err := binding.ValidateScope(runtime.bindingScope(clientID)); err != nil {
			return nil, err
		}
	}
	return runtime, nil
}

func (r *Runtime) scope(clientID string) (binding.Scope, error) {
	if _, ok := r.clients[clientID]; !ok {
		return binding.Scope{}, contract.ErrInvalidArgument
	}
	return r.bindingScope(clientID), nil
}

func (r *Runtime) bindingScope(clientID string) binding.Scope {
	deploy := r.deployment
	return binding.Scope{
		ProductID: deploy.ProductID, Environment: deploy.Environment,
		Issuer: deploy.Issuer, Audience: deploy.Audience, ClientID: clientID,
	}
}

func (r *Runtime) fields(ctx context.Context, scope binding.Scope, workspaceID, op string) (projection, error) {
	rule, err := resolveWorkspace(ctx, r.workspace, scope, workspaceID)
	return projection{Op: op, ClientLimits: r.clients[scope.ClientID], WorkspaceID: workspaceID, Rule: rule}, err
}

func (r *Runtime) store(p projection, transform func(*projection) error) (*binding.Store, *[]byte) {
	var raw []byte
	applier := binding.WithProjectionApplier(func(ctx context.Context, validated []byte) ([]byte, error) {
		request := p
		request.Binding = validated
		if transform != nil {
			if err := transform(&request); err != nil {
				return nil, err
			}
		}
		answer, err := applySession(ctx, r.db, request)
		raw = answer
		return answer, err
	})
	return applier, &raw
}

func (r *Runtime) live(ctx context.Context, scope binding.Scope, accessToken, subject string, kind binding.EvidenceKind) (LiveAccess, error) {
	live, err := dependency(ctx, func(ctx context.Context) (LiveAccess, error) {
		return r.options.VerifyAccess(ctx, scope, accessToken)
	})
	if err != nil {
		return LiveAccess{}, err
	}
	clientID := scope.ClientID
	if kind == binding.MachineEvidence {
		clientID = subject
	}
	if !live.Active || live.Issuer != scope.Issuer || live.Subject != subject || live.ClientID != clientID ||
		!slices.Contains(live.Audience, scope.Audience) || slices.Contains(live.Audience, "") ||
		!millis(live.ExpiresAt) || live.ExpiresAt <= time.Now().UnixMilli() {
		return LiveAccess{}, contract.ErrUnauthenticated
	}
	if principal := live.Principal; principal != nil {
		identity := principal.Identity()
		product, environment, _ := principal.Scope()
		if identity.Issuer != scope.Issuer || identity.Subject != subject ||
			product != scope.ProductID || environment != scope.Environment ||
			principal.Kind() != string(kind) || !millis(principal.ExpiresAt()) ||
			principal.ExpiresAt() <= time.Now().UnixMilli() {
			return LiveAccess{}, contract.ErrUnauthenticated
		}
	}
	return live, nil
}

// A new token is insufficient evidence that the login session is still live.
func (r *Runtime) checkOrigin(ctx context.Context, t storedTokens, family *binding.Family) error {
	if r.options.CheckSession == nil {
		return nil
	}
	if !identifier.MatchString(t.ProviderSessionID) || !millis(t.ProviderVerifiedAt) {
		return contract.ErrUnauthenticated
	}
	if t.EnterpriseEvidence != nil {
		e, err := contract.ReadEnterpriseEvidence(t.EnterpriseEvidence)
		if err != nil || e.ProviderSessionID != t.ProviderSessionID || e.VerifiedAt != t.ProviderVerifiedAt {
			return contract.ErrUnauthenticated
		}
	}
	_, err := dependency(ctx, func(ctx context.Context) (bool, error) {
		return true, r.options.CheckSession(ctx, t.ProviderSessionID, t.ProviderSubject, t.ProviderVerifiedAt, t.EnterpriseEvidence != nil)
	})
	if family != nil && errors.Is(err, contract.ErrUnauthenticated) {
		var nonce [16]byte
		rand.Read(nonce[:])
		cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer cancel()
		if _, e := r.Revoke(cleanup, Actor{Principal: family.Principal}, family.FamilyID, hex.EncodeToString(nonce[:])); e != nil {
			return e
		}
	}
	return err
}

func (r *Runtime) Begin(ctx context.Context, clientID string, execution *binding.ExecutionBinding) (binding.Flow, error) {
	if err := checkContext(ctx); err != nil {
		return binding.Flow{}, err
	}
	scope, err := r.scope(clientID)
	if err != nil {
		return binding.Flow{}, err
	}
	return r.binding.Begin(ctx, scope, execution)
}

func (r *Runtime) Issue(ctx context.Context, clientID string, input Issue) (binding.IssuedFamily, error) {
	if err := checkContext(ctx); err != nil {
		return binding.IssuedFamily{}, err
	}
	scope, err := r.scope(clientID)
	if err != nil {
		return binding.IssuedFamily{}, err
	}
	proof := input.Evidence
	if proof.Kind != binding.HumanEvidence && proof.Kind != binding.MachineEvidence || !validTokens(input.Tokens) {
		return binding.IssuedFamily{}, contract.ErrUnauthenticated
	}
	p, err := r.fields(ctx, scope, input.WorkspaceID, "issue")
	if err != nil {
		return binding.IssuedFamily{}, err
	}
	if !validLabel(input.DeviceLabel) {
		return binding.IssuedFamily{}, contract.ErrInvalidArgument
	}
	if err := validateEnterprise(scope, proof.Subject, input.WorkspaceID, input.EnterpriseEvidence); err != nil {
		return binding.IssuedFamily{}, err
	}
	p.AuthenticatedAt = input.AuthenticatedAt
	if p.AuthenticatedAt == 0 && input.EnterpriseEvidence != nil {
		p.AuthenticatedAt = input.EnterpriseEvidence.AuthTime
	}
	if p.AuthenticatedAt != 0 && (!millis(p.AuthenticatedAt) || p.AuthenticatedAt > time.Now().UnixMilli()) ||
		proof.Kind == binding.MachineEvidence && (input.Tokens.RefreshToken != "" || p.AuthenticatedAt != 0 || input.EnterpriseEvidence != nil) {
		return binding.IssuedFamily{}, contract.ErrUnauthenticated
	}
	live, err := r.live(ctx, scope, input.Tokens.AccessToken, proof.Subject, proof.Kind)
	if err != nil {
		return binding.IssuedFamily{}, err
	}
	proof.ExpiresAt = min(proof.ExpiresAt, live.ExpiresAt)
	p.DeviceLabel = input.DeviceLabel
	stored := storedTokens{
		ProviderTokens: input.Tokens, ProviderSessionID: input.ProviderSessionID, ProviderVerifiedAt: input.ProviderVerifiedAt, ProviderSubject: proof.Subject, EnterpriseEvidence: enterprisePayload(input.EnterpriseEvidence),
	}
	if proof.Kind == binding.HumanEvidence {
		if err := r.checkOrigin(ctx, stored, nil); err != nil {
			return binding.IssuedFamily{}, err
		}
	}
	store, _ := r.store(p, func(p *projection) error {
		var selected struct {
			FamilyID string `json:"familyId"`
		}
		if json.Unmarshal(p.Binding, &selected) != nil {
			return contract.ErrUnavailable
		}
		envelope, err := sealTokens(r.options.Cipher, scope, selected.FamilyID, 1, stored)
		p.Envelope = envelope
		return err
	})
	expires := time.Now().UnixMilli() + p.AbsoluteMs
	if proof.Kind == binding.MachineEvidence {
		if input.Execution == nil {
			return binding.IssuedFamily{}, contract.ErrUnauthenticated
		}
		return store.IssueMachine(ctx, scope, binding.MachineIssue{
			Flow: input.Flow, Evidence: proof, ExpiresAt: expires,
			CredentialID: input.Execution.CredentialID, ExecutionID: input.Execution.ExecutionID,
		})
	}
	if input.Execution != nil {
		return binding.IssuedFamily{}, contract.ErrUnauthenticated
	}
	issue := binding.HumanIssue{Flow: input.Flow, Evidence: proof, ExpiresAt: expires}
	if input.Tokens.RefreshToken != "" {
		fingerprint := digest(input.Tokens.RefreshToken)
		issue.RefreshDigest = &fingerprint
	}
	return store.IssueHuman(ctx, scope, issue)
}

// Use obtains the sealed token, verifies provider liveness, then checks the
// exact family revision and current workspace policy again before accepting it.
func (r *Runtime) Use(ctx context.Context, clientID string, input Use) (Used, error) {
	if err := checkContext(ctx); err != nil {
		return Used{}, err
	}
	scope, err := r.scope(clientID)
	if err != nil {
		return Used{}, err
	}
	p, err := r.fields(ctx, scope, input.WorkspaceID, "inspect")
	if err != nil {
		return Used{}, err
	}
	store, reply := r.store(p, nil)
	inspected, err := store.Verify(ctx, scope, input.Handle, input.Execution)
	if err != nil {
		return Used{}, err
	}
	tokens, err := openTokens(r.options.Cipher, scope, inspected, *reply)
	if err != nil {
		return Used{}, err
	}
	var evidence *contract.EnterpriseEvidence
	if tokens.EnterpriseEvidence != nil {
		evidence, err = contract.ReadEnterpriseEvidence(tokens.EnterpriseEvidence)
		if err != nil {
			return Used{}, err
		}
	}
	kind := binding.HumanEvidence
	if inspected.Kind == binding.AgentFamily {
		kind = binding.MachineEvidence
	} else if err := r.checkOrigin(ctx, tokens, &inspected); err != nil {
		return Used{}, err
	}
	live, err := r.live(ctx, scope, tokens.AccessToken, tokens.ProviderSubject, kind)
	if err != nil {
		return Used{}, err
	}
	checked, err := r.check(ctx, scope, input, inspected.Revision, live.ExpiresAt)
	if err != nil {
		return Used{}, err
	}
	// Sign-in matched auth_time at second precision. The sealed origin is
	// preserved across refresh, so a new access token cannot reset the age.
	var at int64
	if kind == binding.HumanEvidence && r.options.CheckSession != nil {
		at = tokens.ProviderVerifiedAt / 1000 * 1000
	}
	return Used{Family: checked, Live: live, EnterpriseEvidence: evidence, AuthenticatedAt: at}, nil
}

func (r *Runtime) Check(ctx context.Context, clientID string, input Use) (binding.Family, error) {
	if err := checkContext(ctx); err != nil {
		return binding.Family{}, err
	}
	scope, err := r.scope(clientID)
	if err != nil {
		return binding.Family{}, err
	}
	return r.check(ctx, scope, input, 0, 0)
}

func (r *Runtime) check(ctx context.Context, scope binding.Scope, input Use, expectedRevision, expectedAccessUntil int64) (binding.Family, error) {
	p, err := r.fields(ctx, scope, input.WorkspaceID, "check")
	if err != nil {
		return binding.Family{}, err
	}
	p.ExpectedRevision, p.ExpectedAccessUntil, p.Activity = expectedRevision, expectedAccessUntil, input.Activity
	store, _ := r.store(p, nil)
	return store.Verify(ctx, scope, input.Handle, input.Execution)
}

func (r *Runtime) Refresh(ctx context.Context, clientID string, input Use) (binding.Family, error) {
	if err := checkContext(ctx); err != nil {
		return binding.Family{}, err
	}
	scope, err := r.scope(clientID)
	if err != nil {
		return binding.Family{}, err
	}
	if input.Execution != nil {
		return binding.Family{}, contract.ErrUnauthenticated
	}
	p, err := r.fields(ctx, scope, input.WorkspaceID, "reserve")
	if err != nil {
		return binding.Family{}, err
	}
	store, reply := r.store(p, nil)
	reserved, err := store.Reserve(ctx, scope, input.Handle)
	if err != nil {
		return binding.Family{}, err
	}
	previous, err := openTokens(r.options.Cipher, scope, reserved.Family, *reply)
	if err != nil || previous.RefreshToken == "" {
		return binding.Family{}, contract.ErrUnavailable
	}
	if err := r.checkOrigin(ctx, previous, &reserved.Family); err != nil {
		return binding.Family{}, err
	}
	// Any possible dispatch consumes the attempt. The old family stays
	// closed on a lost reply because replaying its predecessor can be unsafe.
	predecessor := digest(previous.RefreshToken)
	var captured string
	capture := func(ctx context.Context, tokens ProviderTokens) error {
		if r.options.RevokeRefresh == nil {
			return nil
		}
		if !validTokens(tokens) || tokens.RefreshToken == "" || tokens.RefreshToken == previous.RefreshToken {
			return contract.ErrUnauthenticated
		}
		stored := previous
		stored.ProviderTokens = tokens
		envelope, err := sealTokens(r.options.Cipher, scope, reserved.FamilyID, reserved.Revision+1, stored)
		if err != nil {
			return err
		}
		fingerprint := digest(tokens.RefreshToken)
		if err := r.captureSuccessor(ctx, scope, reserved, predecessor, fingerprint, envelope); err != nil {
			return err
		}
		captured = fingerprint
		return nil
	}
	exchanged, err := dependency(ctx, func(ctx context.Context) (RefreshedTokens, error) {
		return r.options.ExchangeRefresh(ctx, scope, previous.RefreshToken, capture)
	})
	if err != nil {
		return binding.Family{}, err
	}
	evidence, tokens := exchanged.Evidence, exchanged.Tokens
	if evidence.Kind != binding.HumanEvidence || evidence.Subject != previous.ProviderSubject ||
		evidence.ProofID != predecessor || !validTokens(tokens) ||
		tokens.RefreshToken == "" || tokens.RefreshToken == previous.RefreshToken {
		return binding.Family{}, contract.ErrUnauthenticated
	}
	if r.options.RevokeRefresh != nil && captured != digest(tokens.RefreshToken) {
		return binding.Family{}, contract.ErrUnavailable
	}
	live, err := r.live(ctx, scope, tokens.AccessToken, previous.ProviderSubject, binding.HumanEvidence)
	if err != nil {
		return binding.Family{}, err
	}
	evidence.ExpiresAt = min(evidence.ExpiresAt, live.ExpiresAt)
	if err := r.checkOrigin(ctx, previous, &reserved.Family); err != nil {
		return binding.Family{}, err
	}
	p, err = r.fields(ctx, scope, input.WorkspaceID, "finish")
	if err != nil {
		return binding.Family{}, err
	}
	p.ExpectedRevision = reserved.Revision
	p.Envelope, err = sealTokens(r.options.Cipher, scope, reserved.FamilyID, reserved.Revision+1, storedTokens{
		ProviderTokens: tokens, ProviderSessionID: previous.ProviderSessionID, ProviderVerifiedAt: previous.ProviderVerifiedAt, ProviderSubject: previous.ProviderSubject, EnterpriseEvidence: previous.EnterpriseEvidence,
	})
	if err != nil {
		return binding.Family{}, err
	}
	store, _ = r.store(p, nil)
	return store.Finish(ctx, scope, binding.FinishRefresh{
		Handle: input.Handle, Attempt: reserved.Attempt, Evidence: evidence, RefreshDigest: digest(tokens.RefreshToken),
	})
}
