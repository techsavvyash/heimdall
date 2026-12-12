package main

import (
	"context"
	"encoding/json"
	h "github.com/techsavvyash/heimdall/sdk/go"
	"github.com/techsavvyash/heimdall/sdk/go/internal/configuration"
	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
	"github.com/techsavvyash/heimdall/sdk/go/policy"
	"time"
)

type policyConfig struct {
	Document     json.RawMessage
	Declarations policy.Declarations
	Clients      []h.ClientPolicy
	Invoice      *struct {
		Document     json.RawMessage
		Declarations policy.Declarations
	}
}
type policyHost struct {
	Connection                connection
	Limits, Deadlines         map[string]int64
	Records, Drained, Authors map[string]string
}

func configurePolicies(opt *h.Options, s options) error {
	p := s.PolicyStack
	compiled, err := policy.ParseJSON(p.Document, p.Declarations)
	if err != nil {
		return err
	}
	operator := func(_ context.Context, a *h.Principal, _ h.RolePolicyAuthorization) (bool, error) {
		return a.Identity().Subject == s.Operator, nil
	}
	drained := func(ctx context.Context, id, proof string) (bool, error) {
		return proof != "" && settings(ctx).Drained[id] == proof, nil
	}
	opt.PermissionBatchSize = 7
	opt.ClientPolicies = p.Clients
	opt.ResourceAccess = nil
	opt.RolePolicy = &h.WorkspaceRolePolicyOptions{
		Authorize: operator, AuthorizeMaintenance: operator,
		AuthorizeGrant: func(ctx context.Context, a *h.Principal, req h.RolePolicyAuthorization, _ string) (bool, error) {
			return operator(ctx, a, req)
		},
		VerifyQuiescence: func(ctx context.Context, a *h.Principal, r h.RolePolicyRecovery) (bool, error) {
			if a.Identity().Subject != s.Operator {
				return false, nil
			}
			return drained(ctx, r.OperationID, r.Proof)
		},
	}
	opt.ResourceManagement = &h.ResourceManagementOptions{
		CreatorRelations: map[string]string{"invoice": "author", "expense": "author"},
		AuthorizeLifecycle: func(ctx context.Context, a *h.Principal, ref h.ResourceRef, incarnation, action string) (bool, error) {
			author := settings(ctx).Authors[incarnation]
			if action == "initialize" && author != "" {
				return a.Identity().Subject == author, nil
			}
			return a.Identity().Subject == s.Operator, nil
		},
		Lookup: func(ctx context.Context, r h.ResourceRef) (string, error) {
			return settings(ctx).Records[r.WorkspaceID+"/"+r.Type+"/"+r.ID], nil
		},
		AuthorizeRecovery: func(_ context.Context, a *h.Principal, _, _ string) (bool, error) {
			return a.Identity().Subject == s.Operator, nil
		},
		VerifyQuiescence: func(ctx context.Context, r h.ResourceRecoveryContext, proof string) (bool, error) {
			return drained(ctx, r.OperationID, proof)
		},
	}
	opt.ResourcePolicies = map[string]h.ResourcePolicy{"expense": {Policy: compiled, Resolvers: map[string]policy.AttributeResolver{
		"actor.limit": func(ctx context.Context, lookup policy.Lookup) (policy.Observation, error) {
			limit, ok := settings(ctx).Limits[lookup.Actor.ID]
			if !ok {
				return policy.Observation{}, h.ErrUnavailable
			}
			return policy.Observation{Value: limit}, nil
		},
	}}}
	if p.Invoice != nil {
		invoice, err := policy.ParseJSON(p.Invoice.Document, p.Invoice.Declarations)
		if err != nil {
			return err
		}
		opt.ResourcePolicies["invoice"] = h.ResourcePolicy{
			Policy: invoice,
			Resolvers: map[string]policy.AttributeResolver{
				"resource.deadline": func(ctx context.Context, lookup policy.Lookup) (policy.Observation, error) {
					offset, ok := settings(ctx).Deadlines[lookup.Scope.ResourceIncarnation]
					if !ok {
						return policy.Observation{}, h.ErrUnavailable
					}
					at := time.UnixMilli(lookup.NowMillis + offset).UTC().Format("2006-01-02T15:04:05.000Z")
					return policy.Observation{Value: at}, nil
				},
			},
		}
	}
	return nil
}

func (w *worker) policyCommand(ctx context.Context, q request, actor *h.Principal) (any, error) {
	switch q.Op {
	case "policy.contract":
		return policyContract(ctx, q)
	case "policy.batch-contract":
		return policyBatchContract(ctx, q)
	case "policy.compile-model":
		manifest, err := configuration.ParseManifest(q.Input)
		if err != nil {
			return nil, err
		}
		return contract.CompileTenantModel(manifest, contract.Binding{
			ProductID: manifest.ProductID, ClientKey: "web",
			ManifestVersion: manifest.Version, TransportProfile: "loopback",
		})
	}
	t := w.app.Tenant(q.Workspace)
	p := t.RolePolicy()
	r := t.Resource(q.Name, q.Target)
	var result any
	var err error
	switch q.Op {
	case "policy.discover":
		return discoverRecords(ctx, q, t, actor)
	case "policy.guard":
		return guardOperation(ctx, q, t, actor)
	case "policy.permissions":
		rights, err := t.Permissions(ctx, actor)
		return record{"permissions": rights}, err
	case "policy.batch":
		return dispatch(q.Input, func(actions []string) (record, error) {
			d, err := t.CheckPermissions(ctx, actor, actions)
			return record{"decisions": d}, err
		})
	case "policy.roles.read":
		return p.Read(ctx, actor)
	case "policy.roles.preview":
		return p.Preview(ctx, actor)
	case "policy.roles.initialize":
		return manage(ctx, q, actor, p.Initialize)
	case "policy.roles.set":
		return manage(ctx, q, actor, p.Set)
	case "policy.roles.create":
		return manage(ctx, q, actor, p.Create)
	case "policy.roles.update":
		return manage(ctx, q, actor, p.Update)
	case "policy.roles.retire":
		return manage(ctx, q, actor, p.Retire)
	case "policy.roles.assign":
		return manage(ctx, q, actor, p.Assign)
	case "policy.roles.unassign":
		return manage(ctx, q, actor, p.Unassign)
	case "policy.roles.recover":
		return manage(ctx, q, actor, p.Recover)
	case "policy.recover":
		result, err = manage(ctx, q, actor, t.RecoverResource)
	case "policy.resource.initialize":
		result, err = manage(ctx, q, actor, r.Initialize)
	case "policy.resource.grant":
		result, err = manage(ctx, q, actor, r.Grant)
	case "policy.resource.revoke":
		result, err = manage(ctx, q, actor, r.Revoke)
	case "policy.resource.retire":
		result, err = manage(ctx, q, actor, r.Retire)
	case "policy.resource.can", "policy.resource.require":
		var input struct {
			Incarnation string
			Attributes  h.Attributes
		}
		if json.Unmarshal(q.Input, &input) != nil {
			return nil, h.ErrInvalidArgument
		}
		if q.Op == "policy.resource.require" {
			err := r.RequireAt(ctx, actor, q.Permission, input.Incarnation, input.Attributes)
			return record{"allowed": true}, err
		}
		var allowed bool
		if input.Incarnation == "" {
			allowed, err = r.CanWithAttributes(ctx, actor, q.Permission, input.Attributes)
		} else {
			allowed, err = r.CanAt(ctx, actor, q.Permission, input.Incarnation, input.Attributes)
		}
		return record{"allowed": allowed}, err
	default:
		return nil, h.ErrInvalidArgument
	}
	if err != nil {
		return nil, err
	}
	receipt := result.(h.ResourceMutationStatus)
	return record{"status": receipt.Status, "operationId": receipt.OperationID}, nil
}
