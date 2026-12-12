package heimdall

import (
	"context"
	"maps"
	"reflect"
	"slices"

	"github.com/techsavvyash/heimdall/sdk/go/internal/configuration"
	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
	"github.com/techsavvyash/heimdall/sdk/go/internal/modelbinding"
	"github.com/techsavvyash/heimdall/sdk/go/internal/rolepolicy"
)

func roleProfile(profile string) string {
	if profile == "" {
		return "production"
	}
	return profile
}
func sameRoleGroups(a, b map[string][]string) bool {
	return maps.EqualFunc(a, b, func(left, right []string) bool {
		l, r := slices.Clone(left), slices.Clone(right)
		slices.Sort(l)
		slices.Sort(r)
		return slices.Equal(l, r)
	})
}
func compatibleRolePolicyModels(current, previous *configuration.Deployment) bool {
	active, old := current.Config(), previous.Config()
	if old.ProductID != active.ProductID || old.Environment != active.Environment ||
		old.Issuer != active.Issuer || old.Audience != active.Audience || old.ZitadelProjectID != active.ZitadelProjectID ||
		old.ClientID != active.ClientID || old.ClientKey != active.ClientKey || roleProfile(old.TransportProfile) != roleProfile(active.TransportProfile) ||
		old.OpenFGA.URL != active.OpenFGA.URL || old.OpenFGA.PrivateHTTPOrigin != active.OpenFGA.PrivateHTTPOrigin ||
		old.OpenFGA.StoreID != active.OpenFGA.StoreID || old.ManifestVersion >= active.ManifestVersion {
		return false
	}
	artifact, prior := current.Artifact(), previous.Artifact()
	manifest, oldManifest := current.Manifest(), previous.Manifest()
	return (old.OpenFGA.ModelID != active.OpenFGA.ModelID || prior.ModelHash == artifact.ModelHash) &&
		prior.RolePolicy != nil && artifact.RolePolicy != nil &&
		oldManifest.OwnerRole == manifest.OwnerRole && oldManifest.MultipleOwners == manifest.MultipleOwners &&
		maps.Equal(prior.Roles, artifact.Roles) && maps.Equal(prior.Permissions, artifact.Permissions) &&
		reflect.DeepEqual(prior.Resources, artifact.Resources) && sameRoleGroups(oldManifest.Roles, manifest.Roles) &&
		sameRoleGroups(oldManifest.Delegation, manifest.Delegation)
}

func capturePreviousRolePolicyModels(
	current *configuration.Deployment,
	options *WorkspaceRolePolicyOptions,
	credential func(context.Context) (string, error),
) (func(context.Context, rolepolicy.Binding) (*modelbinding.PinnedModel, error), error) {
	if options == nil || len(options.PreviousDeployments) == 0 {
		return nil, nil
	}
	if current == nil || credential == nil {
		return nil, ErrInvalidArgument
	}
	active := current.Config()
	models := map[rolepolicy.Binding]*modelbinding.PinnedModel{}
	for _, candidate := range options.PreviousDeployments {
		old, err := configuration.Parse(candidate.ConfigJSON, candidate.ManifestJSON)
		if err != nil || !compatibleRolePolicyModels(current, old) {
			return nil, ErrInvalidArgument
		}
		config, artifact := old.Config(), old.Artifact()
		binding := rolepolicy.Binding{
			StoreID: config.OpenFGA.StoreID, ModelID: config.OpenFGA.ModelID, ModelHash: artifact.ModelHash, ManifestVersion: config.ManifestVersion,
		}
		if models[binding] != nil {
			return nil, ErrInvalidArgument
		}
		model, err := modelbinding.New(
			modelbinding.Config{
				URL: active.OpenFGA.URL, PrivateHTTPOrigin: active.OpenFGA.PrivateHTTPOrigin,
				StoreID: active.OpenFGA.StoreID, ModelID: config.OpenFGA.ModelID, Profile: roleProfile(active.TransportProfile),
			},
			old.Manifest(), contract.Binding{
				ProductID: config.ProductID, ClientKey: config.ClientKey, ManifestVersion: config.ManifestVersion, TransportProfile: config.TransportProfile,
			},
			artifact, credential,
		)
		if err != nil {
			return nil, err
		}
		models[binding] = model
	}
	return func(ctx context.Context, binding rolepolicy.Binding) (*modelbinding.PinnedModel, error) {
		if ctx == nil {
			return nil, ErrInvalidArgument
		}
		model := models[binding]
		if model == nil {
			return nil, ErrUnavailable
		}
		verified, err := model.Verify(ctx)
		if err != nil {
			return nil, err
		}
		if verified.StoreID() != binding.StoreID || verified.ModelID() != binding.ModelID || verified.ModelHash() != binding.ModelHash {
			return nil, ErrUnavailable
		}
		return model, nil
	}, nil
}
