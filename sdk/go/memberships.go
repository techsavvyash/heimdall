package heimdall

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"time"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
	"github.com/techsavvyash/heimdall/sdk/go/internal/modelbinding"
	"github.com/techsavvyash/heimdall/sdk/go/internal/postgres"
)

type MembershipInput struct {
	Target         Identity
	IdempotencyKey string
	// ExpectedDirectRoles, when non-nil, requires this role snapshot before dispatch.
	ExpectedDirectRoles []string
}

type MembershipRolesInput struct {
	MembershipInput
	Roles []string
}

type MembershipImportInput struct {
	Target         Identity
	Roles          []string
	IdempotencyKey string
}

type MembershipImportScope struct {
	ProductID, Environment, WorkspaceID string
	Actor, Target                       Identity
	Roles                               []string
}

type MembershipImportPolicy func(context.Context, MembershipImportScope) (bool, error)

type MembershipStatus struct {
	OperationID string `json:"operationId"`
	WorkspaceID string `json:"workspaceId"`
	Status      string `json:"status"`
	Reason      string `json:"reason,omitempty"`
}

type Memberships struct {
	tenant *Tenant
	// Only internal enrollment supplies a further restriction on the managed invitation grant.
	eligibility func(context.Context) (bool, error)
	validUntil  int64
}

type membershipRuntime struct {
	directory            *membershipDirectory
	ownerRole            string
	authorizeImport      MembershipImportPolicy
	authorizeOwnerImport MembershipImportPolicy
	multipleOwners       bool
	gate                 IdentityGate
	model                *modelbinding.PinnedModel
	workspace            func(context.Context, string) (*postgres.ManagedWorkspace, error)
	boundIdentity        bool
	requireRoleBinding   func(context.Context, string, string) error
}

func (r *membershipRuntime) workspaceForMutation(ctx context.Context, workspaceID string, pending, retiring bool) (*postgres.ManagedWorkspace, error) {
	workspace, err := r.workspace(ctx, workspaceID)
	if err != nil || workspace == nil {
		return nil, err
	}
	if workspace.MutationBlocked != pending {
		if r.boundIdentity {
			return nil, ErrUnavailable
		}
		return nil, nil
	}
	if workspace.Lifecycle != "active" && !(retiring && workspace.Lifecycle == "suspended") {
		return nil, nil
	}
	if r.requireRoleBinding != nil {
		if err := r.requireRoleBinding(ctx, workspaceID, workspace.Revision); err != nil {
			return nil, err
		}
	}
	return workspace, nil
}

func (t *Tenant) Memberships() *Memberships {
	if t == nil || t.client == nil || t.client.membership == nil {
		return nil
	}
	return &Memberships{tenant: t}
}

// ImportMember sets exact direct roles using a verified operator bearer and deployment policy.
func (m *Memberships) ImportMember(ctx context.Context, operatorBearer string, input MembershipImportInput) (MembershipStatus, error) {
	if ctx == nil || m == nil || m.tenant == nil || !tenantID.MatchString(m.tenant.id) || input.Roles == nil {
		return MembershipStatus{}, ErrInvalidArgument
	}
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	roles := slices.Clone(input.Roles)
	operator, err := m.tenant.client.onboarding.auth.VerifyMembershipOperator(ctx, operatorBearer)
	if err != nil {
		return MembershipStatus{}, err
	}
	return m.run(ctx, operator, "add_member", MembershipRolesInput{
		MembershipInput: MembershipInput{Target: input.Target, IdempotencyKey: input.IdempotencyKey},
		Roles:           roles,
	}, nil, false, true)
}

// ImportOwner grants ownership to a migration target under separate deployment policy.
func (m *Memberships) ImportOwner(ctx context.Context, operatorBearer string, input MembershipInput) (MembershipStatus, error) {
	if ctx == nil || m == nil || m.tenant == nil || !tenantID.MatchString(m.tenant.id) || input.ExpectedDirectRoles != nil {
		return MembershipStatus{}, ErrInvalidArgument
	}
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	operator, err := m.tenant.client.onboarding.auth.VerifyMembershipOperator(ctx, operatorBearer)
	if err != nil {
		return MembershipStatus{}, err
	}
	return m.mutate(ctx, operator, "import_owner", MembershipRolesInput{MembershipInput: input, Roles: []string{}})
}

// GrantOwner grants ownership to an existing member.
func (m *Memberships) GrantOwner(ctx context.Context, actor *Principal, input MembershipInput) (MembershipStatus, error) {
	return m.mutate(ctx, actor, "grant_owner", MembershipRolesInput{MembershipInput: input, Roles: []string{}})
}

// RevokeOwner revokes only the owner role.
func (m *Memberships) RevokeOwner(ctx context.Context, actor *Principal, input MembershipInput) (MembershipStatus, error) {
	return m.mutate(ctx, actor, "revoke_owner", MembershipRolesInput{MembershipInput: input, Roles: []string{}})
}

// RemoveOwner revokes the owner's membership and all direct grants.
func (m *Memberships) RemoveOwner(ctx context.Context, actor *Principal, input MembershipInput) (MembershipStatus, error) {
	return m.mutate(ctx, actor, "remove_owner", MembershipRolesInput{MembershipInput: input, Roles: []string{}})
}

func (m *Memberships) Add(ctx context.Context, actor *Principal, input MembershipRolesInput) (MembershipStatus, error) {
	return m.mutate(ctx, actor, "add_member", input)
}
func (m *Memberships) AssignRoles(ctx context.Context, actor *Principal, input MembershipRolesInput) (MembershipStatus, error) {
	return m.mutate(ctx, actor, "assign_roles", input)
}
func (m *Memberships) Remove(ctx context.Context, actor *Principal, input MembershipInput) (MembershipStatus, error) {
	return m.mutate(ctx, actor, "remove_member", MembershipRolesInput{MembershipInput: input, Roles: []string{}})
}

// TransferOwnership promotes an eligible existing member before removing the actor's owner grant.
func (m *Memberships) TransferOwnership(ctx context.Context, actor *Principal, input MembershipInput) (MembershipStatus, error) {
	return m.mutate(ctx, actor, "transfer_owner", MembershipRolesInput{MembershipInput: input, Roles: []string{}})
}

// AuthorizeInvitation checks the proposed grant without reserving a membership operation.
func (m *Memberships) AuthorizeInvitation(ctx context.Context, actor *Principal, input MembershipRolesInput) error {
	_, err := m.run(ctx, actor, "add_member", input, nil, true, false)
	return err
}

// AcceptInvitation requires a product-owned claim bound to the verified recipient.
func (m *Memberships) AcceptInvitation(ctx context.Context, recipient *Principal, inviter Identity, input MembershipRolesInput) (MembershipStatus, error) {
	return m.run(ctx, recipient, "add_member", input, &inviter, false, false)
}

func memberStatus(op *postgres.ManagedOperation) MembershipStatus {
	result := MembershipStatus{OperationID: op.OperationID, WorkspaceID: op.WorkspaceID, Status: "pending"}
	switch op.State {
	case "completed":
		result.Status = "confirmed"
	case "uncertain", "dispatching":
		result.Reason = "recovery_required"
	}
	return result
}

func (m *Memberships) mutate(ctx context.Context, principal *Principal, kind string, input MembershipRolesInput) (MembershipStatus, error) {
	return m.run(ctx, principal, kind, input, nil, false, false)
}

func (m *Memberships) run(ctx context.Context, principal *Principal, kind string, input MembershipRolesInput, inviter *Identity, authorizeOnly, importing bool) (MembershipStatus, error) {
	empty := MembershipStatus{}
	if ctx == nil || m == nil || m.tenant == nil || !tenantID.MatchString(m.tenant.id) {
		return empty, ErrInvalidArgument
	}
	c, workspaceID := m.tenant.client, m.tenant.id
	w, port := c.onboarding, c.membership
	actor, err := w.identity(ctx, principal)
	if err != nil {
		return empty, err
	}
	if input.Target.Issuer != w.cfg.Issuer || input.Roles == nil {
		return empty, ErrInvalidArgument
	}
	expected := slices.Clone(input.ExpectedDirectRoles)
	if expected != nil && kind != "assign_roles" && kind != "remove_member" {
		return empty, ErrInvalidArgument
	}
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	intent := contract.Intent{
		SchemaVersion: 1, ProductID: w.cfg.ProductID, Environment: w.cfg.Environment, Kind: kind,
		Actor: actor, Target: contract.Identity{Issuer: input.Target.Issuer, Subject: input.Target.Subject},
		WorkspaceID: workspaceID, Roles: slices.Clone(input.Roles), ManifestVersion: w.cfg.ManifestVersion,
	}
	digest, find, begin := contract.IntentDigests, w.records.FindIntent, w.records.BeginMembership
	if importing {
		digest, find, begin = contract.MembershipImportDigests, w.records.FindMembershipImport, w.records.BeginMembershipImport
	}
	if _, err := digest(intent, input.IdempotencyKey); err != nil {
		return empty, err
	}
	if inviter != nil {
		if inviter.Issuer != w.cfg.Issuer || actor != intent.Target {
			return empty, ErrForbidden
		}
		if _, err := contract.EncodeIdentity(inviter.Issuer, inviter.Subject); err != nil {
			return empty, err
		}
	}
	var existing *postgres.ManagedOperation
	var revision string
	var apply func(context.Context, string) error
	action := "membership." + kind
	if kind == "transfer_owner" {
		action = "ownership.transfer"
	}
	retiring := kind == "retire_workspace"
	if retiring {
		action = "workspace.retire"
	}
	ownerChange := contract.IsOwnerChange(kind)
	importingOwner := kind == "import_owner"
	if ownerChange {
		action = "ownership." + kind
	}
	if authorizeOnly {
		action = "invitation.issue"
	}
	if inviter != nil {
		action = "invitation.accept"
	}
	evaluate := func(operation context.Context) (bool, error) {
		if ownerChange && !port.multipleOwners {
			return false, nil
		}
		if importing || importingOwner {
			policy := port.authorizeImport
			roles := slices.Clone(intent.Roles)
			if importingOwner {
				policy = port.authorizeOwnerImport
				roles = []string{port.ownerRole}
			}
			if policy == nil {
				return false, nil
			}
			slices.Sort(roles)
			allowed, err := policy(operation, MembershipImportScope{
				ProductID: intent.ProductID, Environment: intent.Environment, WorkspaceID: workspaceID,
				Actor: Identity{Issuer: actor.Issuer, Subject: actor.Subject}, Target: input.Target, Roles: roles,
			})
			if err != nil || !allowed {
				return false, err
			}
		}
		var err error
		if !authorizeOnly {
			existing, err = find(operation, intent, input.IdempotencyKey)
		}
		if err != nil {
			return false, err
		}
		if existing != nil && existing.State != "pending" {
			if m.eligibility != nil {
				return m.eligibility(operation)
			}
			return true, nil
		}
		workspace, err := port.workspaceForMutation(operation, workspaceID, existing != nil, retiring)
		if err != nil || workspace == nil {
			return false, err
		}
		plan := intent
		if inviter != nil {
			denied, err := port.gate.Check(operation, *inviter)
			if err != nil || denied {
				return false, err
			}
			plan.Actor = contract.Identity{Issuer: inviter.Issuer, Subject: inviter.Subject}
		}
		revision = workspace.Revision
		if retiring {
			if c.workspaceRetirement == nil || principal.Kind() != "human" {
				return false, nil
			}
			permitted, err := c.workspaceRetirement(operation, principal, workspaceID)
			if err != nil || !permitted {
				return false, err
			}
			encoded, _ := contract.EncodeIdentity(actor.Issuer, actor.Subject)
			allowed, err := port.model.CheckRole(operation, encoded, workspaceID, port.ownerRole)
			if err != nil || !allowed {
				return false, err
			}
			apply = func(ctx context.Context, id string) error {
				return port.model.PurgeWorkspace(ctx, workspaceID, id)
			}
			return true, nil
		}
		if kind == "transfer_owner" {
			apply, err = port.model.PlanOwnershipTransfer(operation, port.ownerRole, intent, false)
		} else if ownerChange {
			apply, err = port.model.PlanOwnerChange(operation, port.ownerRole, intent, false)
		} else if importing {
			apply, err = port.model.PlanMembershipImport(operation, port.ownerRole, intent)
		} else {
			apply, err = port.model.PlanMembership(operation, port.ownerRole, plan, expected)
		}
		if err == nil && m.eligibility != nil {
			return m.eligibility(operation)
		}
		return err == nil, err
	}
	var allowed bool
	if importingOwner {
		allowed, err = w.auth.CheckOwnerImport(ctx, principal, workspaceID, w.cfg.OpenFGA.ModelID, w.cfg.ManifestVersion, evaluate)
	} else if importing {
		allowed, err = w.auth.CheckMembershipImport(ctx, principal, workspaceID, w.cfg.OpenFGA.ModelID, w.cfg.ManifestVersion, evaluate)
	} else {
		allowed, err = w.auth.CheckPermission(ctx, principal, workspaceID, action, w.cfg.OpenFGA.ModelID, w.cfg.ManifestVersion, evaluate)
	}
	if err != nil {
		return empty, err
	}
	if !allowed {
		return empty, ErrForbidden
	}
	if authorizeOnly {
		return empty, nil
	}
	if m.eligibility != nil && time.Now().UnixMilli() >= m.validUntil {
		return empty, ErrForbidden
	}
	op := existing
	requestID := onboardingID()
	if op == nil {
		raw, err := json.Marshal(intent)
		if err != nil {
			return empty, ErrInvalidArgument
		}
		id, at := onboardingID(), time.Now().UnixMilli()
		op, err = begin(ctx, raw, input.IdempotencyKey, postgres.OperationAllocation{
			OperationID: id, WorkspaceID: workspaceID, EventID: onboardingID(), RequestID: requestID,
			PolicyVersion: w.policyVersion, OccurredAt: at, RecordedAt: at,
		}, revision)
		if err != nil {
			return empty, err
		}
		if op.OperationID != id {
			return memberStatus(op), nil
		}
	}
	advance := func(transition string) error {
		at := max(time.Now().UnixMilli(), op.UpdatedAt)
		next, err := w.records.Advance(ctx, op.OperationID, actor, op.Generation, transition, postgres.OperationTransitionMetadata{
			EventID: onboardingID(), RequestID: requestID, PolicyVersion: w.policyVersion,
			OccurredAt: at, RecordedAt: at, NextAttemptAt: at,
		})
		if err == nil {
			op = next
		}
		return err
	}
	resolve := func(err error) (MembershipStatus, error) {
		if errors.Is(err, ErrConflict) && ctx.Err() == nil {
			current, readErr := w.records.Get(ctx, op.OperationID, actor)
			if readErr != nil {
				return empty, readErr
			}
			if current != nil && current.Generation != op.Generation {
				return memberStatus(current), nil
			}
		}
		return empty, err
	}
	if op.State == "pending" && apply != nil {
		if err := advance("dispatch"); err != nil {
			return resolve(err)
		}
		if err := apply(ctx, op.OperationID); err != nil {
			if ctx.Err() == nil {
				if err := advance("uncertain"); err != nil {
					return resolve(err)
				}
			}
			return memberStatus(op), nil
		}
		if err := advance("confirm"); err != nil {
			return resolve(err)
		}
	}
	if op.State == "confirmed" {
		if err := advance("complete"); err != nil {
			return resolve(err)
		}
	}
	return memberStatus(op), nil
}
