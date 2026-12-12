package main

import (
	"context"
	"encoding/json"

	h "github.com/techsavvyash/heimdall/sdk/go"
	"github.com/techsavvyash/heimdall/sdk/go/provisioning"
)

const lifecycleOperatorID = "lifecycle-maintenance"

type lifecycleConfig struct{ ImportTarget, ImportOperator string }

type lifecycleHost struct {
	ImportWorkspace, RetireWorkspace string
	Recovery                         *lifecycleProof
}

type lifecycleProof struct {
	OperationID, WorkspaceID, Kind, EvidenceID string
	Generation                                 int64
}

type lifecycleWorker struct {
	deployment                   options
	product, environment, issuer string
	storeID, modelID             string
}

func (l *lifecycleWorker) isOperator(actor h.Identity) bool {
	return actor.Issuer == l.issuer && actor.Subject == l.deployment.Operator
}

func configureLifecycle(opt *h.Options, s options, product, environment, issuer string) *lifecycleWorker {
	if s.Lifecycle == nil {
		return nil
	}
	var config struct {
		OpenFGA struct{ StoreID, ModelID string }
	}
	// The SDK verifies the complete deployment before handling commands.
	_ = json.Unmarshal(s.Config, &config)
	l := &lifecycleWorker{s, product, environment, issuer, config.OpenFGA.StoreID, config.OpenFGA.ModelID}
	opt.AuthorizeMembershipImport = func(ctx context.Context, scope h.MembershipImportScope) (bool, error) {
		return scope.ProductID == product && scope.Environment == environment &&
			scope.WorkspaceID == settings(ctx).Lifecycle.ImportWorkspace &&
			scope.Actor.Issuer == issuer && scope.Actor.Subject == s.Lifecycle.ImportOperator &&
			scope.Target.Issuer == issuer && scope.Target.Subject == s.Lifecycle.ImportTarget &&
			len(scope.Roles) == 1 && (scope.Roles[0] == "viewer" || scope.Roles[0] == "approver"), nil
	}
	opt.AuthorizeWorkspaceRetirement = func(ctx context.Context, actor *h.Principal, workspace string) (bool, error) {
		return l.isOperator(actor.Identity()) && workspace == settings(ctx).Lifecycle.RetireWorkspace, nil
	}
	return l
}

func (w *worker) lifecycleCommand(ctx context.Context, q request, actor *h.Principal) (any, error) {
	l := w.lifecycle
	if l == nil {
		return nil, h.ErrInvalidArgument
	}
	var input struct {
		OperationID, Subject, Kind string
		Generation                 int64
	}
	if len(q.Input) > 0 && json.Unmarshal(q.Input, &input) != nil {
		return nil, h.ErrInvalidArgument
	}
	tenant := w.app.Tenant(q.Workspace)
	membership := h.MembershipInput{Target: h.Identity{Issuer: l.issuer, Subject: q.Target}, IdempotencyKey: q.Key}
	switch q.Op {
	case "lifecycle.status":
		return w.app.Onboarding().Get(ctx, actor, input.OperationID)
	case "lifecycle.discover":
		discovery, err := w.app.NewWorkspaceDiscovery(h.DiscoveryOptions{
			ActiveKeyID: "workspace", Keys: map[string][]byte{"workspace": l.deployment.CursorKey},
		})
		if err != nil {
			return nil, err
		}
		page, err := discovery.List(ctx, actor, h.WorkspaceListOptions{Limit: q.Page.Limit, Cursor: q.Page.Cursor})
		if err != nil {
			return nil, err
		}
		items := make([]string, 0, len(page.Items))
		for _, item := range page.Items {
			items = append(items, item.ID)
		}
		return record{"items": items, "cursor": page.NextCursor}, nil
	case "lifecycle.import":
		return tenant.Memberships().ImportMember(ctx, q.Raw, h.MembershipImportInput{
			Target: membership.Target, Roles: q.Roles, IdempotencyKey: q.Key,
		})
	case "lifecycle.grantOwner":
		return tenant.Memberships().GrantOwner(ctx, actor, membership)
	case "lifecycle.revokeOwner":
		return tenant.Memberships().RevokeOwner(ctx, actor, membership)
	case "lifecycle.retire":
		return tenant.Retire(ctx, actor, h.WorkspaceRetirementInput{IdempotencyKey: q.Key})
	case "lifecycle.recover":
		var recover = provisioning.RecoverMembership
		switch input.Kind {
		case "add_member":
		case "transfer_owner":
			recover = provisioning.RecoverOwnershipTransfer
		case "retire_workspace":
			recover = provisioning.RecoverWorkspaceRetirement
		default:
			return nil, h.ErrInvalidArgument
		}
		return recover(ctx, w.db, l.deployment.Config, l.deployment.Manifest, provisioning.WorkspaceRecoveryOptions{
			OperationID: input.OperationID, InitiatingIssuer: l.issuer, InitiatingSubject: input.Subject,
			ExpectedGeneration: input.Generation, PolicyVersion: "identity-v1", AuditSinks: []string{"siem"},
			RecoveryToken: l.deployment.OpenFGAKey,
			VerifyQuiescence: func(ctx context.Context, scope provisioning.WorkspaceRecoveryScope) (provisioning.WorkspaceRecoveryEvidence, error) {
				proof := settings(ctx).Lifecycle.Recovery
				if proof == nil || actor == nil || !l.isOperator(actor.Identity()) ||
					scope.ProductID != l.product || scope.Environment != l.environment ||
					scope.StoreID != l.storeID || scope.ModelID != l.modelID ||
					scope.OperationID != proof.OperationID || scope.WorkspaceID != q.Workspace ||
					scope.WorkspaceID != proof.WorkspaceID || scope.Generation != proof.Generation || scope.Kind != proof.Kind {
					return provisioning.WorkspaceRecoveryEvidence{}, nil
				}
				return provisioning.WorkspaceRecoveryEvidence{OperatorID: lifecycleOperatorID, EvidenceID: proof.EvidenceID}, nil
			},
		})
	default:
		return nil, h.ErrInvalidArgument
	}
}
