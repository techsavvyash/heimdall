package heimdall

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"time"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
	"github.com/techsavvyash/heimdall/sdk/go/internal/delegation"
	"github.com/techsavvyash/heimdall/sdk/go/internal/identity"
	"github.com/techsavvyash/heimdall/sdk/go/internal/outbound"
	"github.com/techsavvyash/heimdall/sdk/go/internal/resourcepolicy"
	"github.com/techsavvyash/heimdall/sdk/go/internal/resources"
	"github.com/techsavvyash/heimdall/sdk/go/policy"
)

type Attributes = map[string]any
type ResourcePolicy = resourcepolicy.Options

type resourceActivation struct {
	management *resourceManagementConfig
	registry   *managedPolicyRegistry
}

func captureResourceAccess(options Options, manifest contract.Manifest, artifact contract.TenantModel, clients bool) (*resourceActivation, error) {
	management, err := captureResourceManagement(options.ResourceManagement, manifest, artifact)
	if err != nil {
		return nil, err
	}
	if management == nil {
		if options.ResourcePolicies != nil {
			return nil, ErrInvalidArgument
		}
		return nil, nil
	}
	managed := options.Storage.Managed
	if options.ResourceAccess != nil || !clients || managed == nil || managed.Workspace == nil || managed.Operations == nil || options.Storage.BoundSessions == nil {
		return nil, ErrInvalidArgument
	}
	registry, err := captureManagedPolicies(manifest, options.ResourcePolicies)
	if err != nil {
		return nil, err
	}
	return &resourceActivation{management: management, registry: registry}, nil
}

type recordAccess struct {
	port       policyAdministration
	activation *resourceActivation
	managed    *ManagedStorage
	records    *managedResources
	evaluator  *managedPolicyEvaluator
}

func (p policyAdministration) enableResources(ctx context.Context, activation *resourceActivation, db *sql.DB, managed *ManagedStorage, artifact contract.TenantModel) (*recordAccess, error) {
	cfg := p.cfg
	result := &recordAccess{port: p, activation: activation, managed: managed}
	digest := sha256.Sum256([]byte(p.version + "." + activation.registry.combinedDigest()))
	scope := resources.Scope{ProductID: cfg.ProductID, Environment: cfg.Environment, StoreID: cfg.OpenFGA.StoreID, ModelID: cfg.OpenFGA.ModelID, ModelHash: artifact.ModelHash, ManifestVersion: cfg.ManifestVersion, PolicyRevision: hex.EncodeToString(digest[:])}
	actors := resourceAdministrationActors{
		verify: func(ctx context.Context, actor *Principal, workspace, action string) (string, error) {
			return p.verify(ctx, actor, workspace, "resource."+action)
		},
		authorize: result.authorize,
		audit: func(_ context.Context, actor *Principal, event resources.MutationAudit) error {
			rec := event.Resource
			return p.auth.CommitPolicy(actor, rec.WorkspaceID, event.Action, event.Stage, event.OperationID, cfg.OpenFGA.ModelID, cfg.ManifestVersion, p.version, rec.Type, rec.ID, rec.Incarnation, event.Status)
		},
	}
	if authorize := activation.management.authorizeRecovery; authorize != nil {
		actors.verifyRecovery = func(ctx context.Context, actor *Principal, workspace, operationID string) (string, error) {
			return p.verifyWithPolicy(ctx, actor, workspace, "resource.recover", func(ctx context.Context) (allowed bool, err error) {
				defer func() {
					if recover() != nil {
						allowed, err = false, ErrUnavailable
					}
				}()
				return authorize(ctx, actor, workspace, operationID)
			})
		}
	}
	records, err := newManagedResources(ctx, activation.management, db, scope, p.model, actors, time.Now)
	if err != nil {
		return nil, err
	}
	result.records = records
	result.evaluator, err = newManagedPolicyEvaluator(activation.registry, managedPolicyOptions{
		scope:     managedPolicyScope{ProductID: cfg.ProductID, Environment: cfg.Environment, Issuer: cfg.Issuer},
		resources: records, db: db, model: p.model, allows: managed.Allows,
	})
	if err != nil {
		return nil, err
	}
	return result, nil
}
func (r *recordAccess) authorize(ctx context.Context, actor *Principal, command resources.Command) (bool, error) {
	ref := ResourceRef(command.Resource.ResourceRef)
	kind := command.Kind
	if kind == resources.Initialize || kind == resources.Retire {
		cfg := r.port.cfg
		authorize := r.activation.management.authorizeLifecycle
		return r.port.auth.CheckComposite(ctx, actor, ref.WorkspaceID, "resource."+string(kind), cfg.OpenFGA.ModelID, cfg.ManifestVersion, "", "resource_"+ref.Type, command.Resource.Incarnation, func(ctx context.Context, _ string) (bool, error) {
			if authorize == nil {
				return false, nil
			}
			if ok, err := r.managed.Allows(ctx, ref.WorkspaceID); err != nil || !ok {
				return false, err
			}
			return authorize(ctx, actor, ref, command.Resource.Incarnation, string(kind))
		})
	}
	if command.Manage == nil {
		return false, nil
	}
	decision, err := r.check(ctx, ref, actor, *command.Manage, "", command.Resource.Incarnation, nil, false)
	return decision.Allowed, err
}
func resourceSubjects(who outbound.Identity) managedPolicySubjects {
	ref := func(person outbound.Actor) policy.Subject {
		return policy.Subject{Kind: person.Kind, ID: person.Subject}
	}
	subjects := managedPolicySubjects{Actor: ref(who.Actor), Authority: ref(who.Authority)}
	if who.Initiator != nil {
		initiator := ref(*who.Initiator)
		subjects.Initiator = &initiator
	}
	return subjects
}
func (r *recordAccess) check(ctx context.Context, ref ResourceRef, actor *Principal, permission, parent, expected string, attributes Attributes, prerequisite bool) (outbound.CheckDecision, error) {
	return r.checkWithConditions(ctx, ref, actor, permission, parent, ResourceConditions{Attributes: attributes, Incarnation: expected}, prerequisite, nil)
}

type resourceConditionsSource func(context.Context, ResourceDiscoveryRecord, *Principal) (ResourceConditions, error)

func (r *recordAccess) checkWithConditions(
	ctx context.Context, ref ResourceRef, actor *Principal, permission, parent string,
	conditions ResourceConditions, prerequisite bool, load resourceConditionsSource,
) (outbound.CheckDecision, error) {
	expected := conditions.Incarnation
	if r == nil || ctx == nil || !tenantID.MatchString(ref.WorkspaceID) || !tenantID.MatchString(ref.ID) || (expected != "" && !tenantID.MatchString(expected)) {
		return outbound.CheckDecision{}, ErrInvalidArgument
	}
	digest := r.evaluator.digest(ref.Type, permission)
	if digest == "" {
		return outbound.CheckDecision{}, ErrInvalidArgument
	}
	cfg := r.port.cfg
	facts := managedPolicyAttributes(conditions.Attributes)
	var binding string
	allowed, err := r.port.auth.CheckComposite(ctx, actor, ref.WorkspaceID, ref.Type+"."+permission, cfg.OpenFGA.ModelID, cfg.ManifestVersion, parent, "resource_"+ref.Type, ref.ID+"."+expected+"."+digest, func(ctx context.Context, _ string) (bool, error) {
		if ok, err := r.managed.Allows(ctx, ref.WorkspaceID); err != nil || !ok {
			return false, err
		}
		who, _, err := verifiedGuardActor(actor)
		if err != nil {
			return false, err
		}
		if ok, err := r.port.auth.AllowsTarget(actor, ref.WorkspaceID, permission, ref.Type); err != nil || !ok {
			return false, err
		}
		incarnation, err := r.activation.management.lookup(ctx, ref)
		if err != nil {
			if cancel := contract.CheckCancellation(ctx); cancel != nil {
				return false, cancel
			}
			return false, ErrUnavailable
		}
		if incarnation == "" || expected != "" && expected != incarnation {
			return false, nil
		}
		if !tenantID.MatchString(incarnation) {
			return false, ErrUnavailable
		}
		target := identity.BusinessTarget{Permission: permission, ResourceType: ref.Type, ResourceID: incarnation}
		if ok, err := r.port.auth.AdmitTarget(ctx, actor, ref.WorkspaceID, target, prerequisite); err != nil || !ok {
			return false, err
		}
		itemFacts := facts
		if load != nil {
			if cancel := contract.CheckCancellation(ctx); cancel != nil {
				return false, cancel
			}
			supplied, err := load(ctx, ResourceDiscoveryRecord{ResourceRef: ref, Incarnation: incarnation}, actor)
			if cancel := contract.CheckCancellation(ctx); cancel != nil {
				return false, cancel
			}
			if err != nil || supplied.Incarnation != "" && !tenantID.MatchString(supplied.Incarnation) {
				return false, ErrUnavailable
			}
			if supplied.Incarnation != "" && supplied.Incarnation != incarnation {
				return false, nil
			}
			itemFacts = managedPolicyAttributes(supplied.Attributes)
		}
		decision, err := r.evaluator.evaluate(ctx, ref.WorkspaceID, ref.Type, managedPolicyTarget{ID: ref.ID, Incarnation: incarnation}, permission, resourceSubjects(who), itemFacts)
		if err != nil || !decision.Allowed || decision.Incarnation != incarnation {
			return false, err
		}
		if decision.BindingDigest == "" {
			return false, ErrUnavailable
		}
		binding = decision.BindingDigest
		return true, nil
	})
	if err != nil || !allowed {
		return outbound.CheckDecision{}, err
	}
	return outbound.CheckDecision{Allowed: true, BindingDigest: binding}, nil
}
func (r *recordAccess) live(ctx context.Context, workspace string, check delegation.AuthorityCheck) (bool, error) {
	target := check.Target
	if target.ResourceType == "" || target.ResourceID == "" {
		return false, nil
	}
	if check.Purpose != "exercise" {
		record, err := r.records.resolve(ctx, workspace, target.ResourceType, target.ResourceID)
		return record != nil, err
	}
	who := outbound.Identity{Actor: outbound.Actor(check.Actor), Authority: outbound.Actor(check.Authority)}
	if check.Initiator != nil {
		initiator := outbound.Actor(*check.Initiator)
		who.Initiator = &initiator
	}
	decision, err := r.evaluator.evaluate(ctx, workspace, target.ResourceType, managedPolicyTarget{Incarnation: target.ResourceID}, target.Permission, resourceSubjects(who), nil)
	return decision.Allowed && decision.Incarnation == target.ResourceID, err
}

func (r *recordAccess) simple(ctx context.Context, ref ResourceRef, actor *Principal, permission, parent string) (bool, error) {
	result, err := r.check(ctx, ref, actor, permission, parent, "", nil, false)
	return result.Allowed, err
}

func (r *recordAccess) prerequisite(ctx context.Context, actor *Principal, request outbound.Request, check outbound.Check, parent string) (outbound.CheckDecision, error) {
	if r == nil || check.Resource == nil {
		return outbound.CheckDecision{}, ErrInvalidArgument
	}
	rec := check.Resource
	return r.check(ctx, ResourceRef{WorkspaceID: request.Scope.WorkspaceID, Type: rec.Type, ID: rec.ID}, actor, check.Permission, parent, rec.Incarnation, check.Attributes, true)
}
