package heimdall

import (
	"context"
	"strings"
	"time"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
	"github.com/techsavvyash/heimdall/sdk/go/internal/delegation"
	"github.com/techsavvyash/heimdall/sdk/go/internal/execution"
	"github.com/techsavvyash/heimdall/sdk/go/internal/identity"
	"github.com/techsavvyash/heimdall/sdk/go/internal/outbound"
)

func verifiedGuardActor(actor *Principal) (outbound.Identity, time.Time, error) {
	if !identity.IsSessionBound(actor) || actor.ClientID() == "" {
		return outbound.Identity{}, time.Time{}, ErrUnauthenticated
	}
	id := actor.Identity()
	if actor.Kind() != "human" && actor.Kind() != "agent" {
		return outbound.Identity{}, time.Time{}, ErrUnauthenticated
	}
	if task := identity.ExecutionOf(actor); task != nil {
		evidence, ok := task.Evidence.(delegation.ExecutionEvidence)
		if !ok || evidence.ExecutionID == "" {
			return outbound.Identity{}, time.Time{}, ErrUnauthenticated
		}
		result := outbound.Identity{Actor: outbound.Actor(task.Actor), Authority: outbound.Actor(task.Context.Authority), Mode: task.Context.Mode, ExecutionID: evidence.ExecutionID}
		if task.Context.Initiator != nil {
			v := outbound.Actor(*task.Context.Initiator)
			result.Initiator = &v
		}
		return result, time.Time{}, nil
	}
	var authTime time.Time
	if at := identity.SessionAuthenticationTime(actor); at > 0 {
		authTime = time.UnixMilli(at)
	}
	ref := outbound.Actor{Kind: actor.Kind(), Subject: id.Subject, Issuer: id.Issuer}
	return outbound.Identity{Actor: ref, Authority: ref, Mode: "independent"}, authTime, nil
}

type guardResourceCheck func(context.Context, *Principal, outbound.Request, outbound.Check, string) (outbound.CheckDecision, error)

func (p policyAdministration) bindGuard(client *Client, managed *ManagedStorage, registry *execution.Registry, artifact contract.TenantModel, resource guardResourceCheck) {
	if client == nil || client.bound == nil || managed == nil || managed.Allows == nil || registry == nil {
		return
	}
	cfg := p.cfg
	verified := func(actor *Principal) (outbound.Identity, time.Time, error) {
		who, at, err := verifiedGuardActor(actor)
		if err != nil {
			return outbound.Identity{}, time.Time{}, err
		}
		if !registry.Accepts(actor.ClientID(), who.Actor.Kind, who.Mode) {
			return outbound.Identity{}, time.Time{}, ErrUnauthenticated
		}
		return who, at, nil
	}
	client.outboundGuard = func(tenant string) (outbound.Scope, outbound.Authorize[*Principal]) {
		scope := outbound.Scope{ProductID: cfg.ProductID, Environment: cfg.Environment, WorkspaceID: tenant}
		active := func(ctx context.Context) (bool, error) {
			return managed.Allows(ctx, tenant)
		}
		return scope, newOutboundAuthorization(outboundAuthorizationPorts{
			now: time.Now,
			audit: func(ctx context.Context, actor *Principal, req outbound.Request, evaluate func(context.Context, string) (bool, error)) (bool, error) {
				if _, ok := artifact.Permissions[req.Action]; !ok {
					return false, ErrInvalidArgument
				}
				return p.auth.CheckComposite(ctx, actor, tenant, "guard.attempt", cfg.OpenFGA.ModelID, cfg.ManifestVersion, "", "outbound_operation", req.OperationID, evaluate)
			},
			identity: func(_ context.Context, actor *Principal, _ outbound.Request) (outbound.Identity, time.Time, error) {
				return verified(actor)
			},
			workspace: func(ctx context.Context, actor *Principal, req outbound.Request, permission, parent string) (bool, error) {
				if _, ok := artifact.Permissions[permission]; !ok {
					return false, ErrInvalidArgument
				}
				return p.auth.CheckComposite(ctx, actor, tenant, permission, cfg.OpenFGA.ModelID, cfg.ManifestVersion, parent, "workspace", tenant, func(ctx context.Context, _ string) (bool, error) {
					if ok, err := active(ctx); err != nil || !ok {
						return false, err
					}
					if ok, err := p.auth.AdmitTarget(ctx, actor, tenant, identity.BusinessTarget{Permission: permission}, permission != req.Action); err != nil || !ok {
						return false, err
					}
					who, _, err := verified(actor)
					if err != nil {
						return false, err
					}
					key, err := contract.EncodeIdentity(who.Authority.Issuer, who.Authority.Subject)
					if err != nil {
						return false, err
					}
					return p.model.Check(ctx, key, tenant, permission)
				})
			},
			resource: resource,
			effect: func(ctx context.Context, actor *Principal, evidence outbound.Evidence, parent string) (bool, error) {
				binding := strings.Join([]string{evidence.OperationID, evidence.EffectDigest, evidence.DecisionDigest}, ".")
				return p.auth.CheckComposite(ctx, actor, tenant, "guard.dispatch", cfg.OpenFGA.ModelID, cfg.ManifestVersion, parent, "outbound_effect", binding, func(ctx context.Context, _ string) (bool, error) {
					return active(ctx)
				})
			},
		})
	}
}
