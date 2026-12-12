// Package resourcepolicy binds authoring output to the runtime's actual resource declarations.
package resourcepolicy

import (
	"context"
	"encoding/json"
	"maps"
	"slices"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
	"github.com/techsavvyash/heimdall/sdk/go/policy"
)

type Options struct {
	Policy    *policy.Compiled
	Resolvers map[string]policy.AttributeResolver
}

type Registry struct{ active map[string]*Active }
type Active struct {
	kind      string
	compiled  *policy.Compiled
	resolvers map[string]policy.AttributeResolver
}

type Decision struct {
	policy.Decision
	PolicyDigest string
}

func New(manifest contract.Manifest, options map[string]Options) (*Registry, error) {
	result := &Registry{active: make(map[string]*Active, len(options))}
	if len(options) == 0 {
		return result, nil
	}
	roles := slices.Sorted(maps.Keys(manifest.Roles))
	for kind, config := range options {
		resource, ok := manifest.Resources[kind]
		if !ok || config.Policy == nil {
			return nil, contract.ErrInvalidArgument
		}
		actions := slices.Sorted(maps.Keys(resource.Permissions))
		compiled, err := policy.ParseJSON([]byte(config.Policy.CanonicalJSON()), policy.Declarations{
			Actions: actions, WorkspacePermissions: manifest.Permissions, Roles: roles,
			Relations: slices.Sorted(maps.Keys(resource.Relations)),
		})
		if err != nil || compiled.Digest() != config.Policy.Digest() {
			return nil, contract.ErrInvalidArgument
		}
		for _, action := range actions {
			if !compiled.HasAction(action) {
				return nil, contract.ErrInvalidArgument
			}
		}
		resolvers := maps.Clone(config.Resolvers)
		if err := validateResolvers(compiled, resolvers); err != nil {
			return nil, err
		}
		result.active[kind] = &Active{kind: kind, compiled: compiled, resolvers: resolvers}
	}
	return result, nil
}

func validateResolvers(compiled *policy.Compiled, resolvers map[string]policy.AttributeResolver) error {
	if len(resolvers) == 0 {
		return nil
	}
	var document struct {
		Attributes map[string]struct{ Source policy.AttributeSource }
	}
	if err := json.Unmarshal([]byte(compiled.CanonicalJSON()), &document); err != nil {
		return contract.ErrInvalidArgument
	}
	for path, resolver := range resolvers {
		if resolver == nil || document.Attributes[path].Source != policy.Resolver {
			return contract.ErrInvalidArgument
		}
	}
	return nil
}

func (r *Registry) For(kind string) *Active {
	if r == nil {
		return nil
	}
	return r.active[kind]
}

func (a *Active) Digest() string {
	if a == nil {
		return ""
	}
	return a.compiled.Digest()
}

func (a *Active) Evaluate(ctx context.Context, action string, input policy.Evaluation) (Decision, error) {
	if a == nil || input.Scope.ResourceType != a.kind {
		return Decision{}, contract.ErrInvalidArgument
	}
	input.Resolvers = a.resolvers
	result, err := a.compiled.EvaluateBound(ctx, action, input)
	return Decision{Decision: result, PolicyDigest: a.Digest()}, err
}
