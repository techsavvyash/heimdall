package contract

import (
	"fmt"
	"maps"
	"slices"
	"strings"
)

type ResourceRelationMapping struct {
	Assignment string `json:"assignment"`
	Manage     string `json:"manage"`
	Kind       string `json:"kind"`
}

type ResourceMapping struct {
	Type        string                             `json:"type"`
	Relations   map[string]ResourceRelationMapping `json:"relations"`
	Permissions map[string]string                  `json:"permissions"`
}

func fromParent(relation string) map[string]any {
	return map[string]any{"tupleToUserset": map[string]any{
		"tupleset":        map[string]any{"relation": "parent"},
		"computedUserset": map[string]any{"relation": relation},
	}}
}

func compileResources(definitions map[string]ResourceDefinition, workspace map[string]string, types []any) ([]any, map[string]ResourceMapping) {
	if len(definitions) == 0 {
		return types, nil
	}
	resources := make(map[string]ResourceMapping, len(definitions))
	direct := func(target map[string]any) map[string]any {
		return map[string]any{"directly_related_user_types": []any{target}}
	}
	for _, name := range slices.Sorted(maps.Keys(definitions)) {
		definition := definitions[name]
		mapping := ResourceMapping{"resource_" + name, map[string]ResourceRelationMapping{}, map[string]string{}}
		relations := map[string]any{"parent": map[string]any{"this": map[string]any{}}}
		metadata := map[string]any{"parent": direct(map[string]any{"type": "workspace"})}
		for i, name := range slices.Sorted(maps.Keys(definition.Permissions)) {
			mapping.Permissions[name] = fmt.Sprintf("p_%d", i)
		}
		for i, name := range slices.Sorted(maps.Keys(definition.Relations)) {
			relation := definition.Relations[name]
			assignment, management := fmt.Sprintf("r_%d", i), fmt.Sprintf("m_%d", i)
			mapping.Relations[name] = ResourceRelationMapping{assignment, management, relation.Kind}
			relations[assignment] = map[string]any{"this": map[string]any{}}
			relations[management] = modelRef(mapping.Permissions[relation.Manage])
			target := map[string]any{"type": "user"}
			if relation.Kind == "workspace_members" {
				target = map[string]any{"type": "workspace", "relation": "member"}
			}
			metadata[assignment] = direct(target)
		}
		for name, permission := range mapping.Permissions {
			groups := make([]string, 0, len(definition.Permissions[name]))
			for _, terms := range definition.Permissions[name] {
				terms = slices.Clone(terms)
				slices.Sort(terms)
				groups = append(groups, strings.Join(terms, ","))
			}
			slices.Sort(groups)
			alternatives := make([]any, 0, len(groups))
			for _, group := range groups {
				children := []any{}
				for _, term := range strings.Split(group, ",") {
					if name, ok := strings.CutPrefix(term, "relation:"); ok {
						children = append(children, modelRef(mapping.Relations[name].Assignment))
					} else {
						children = append(children, fromParent(workspace[strings.TrimPrefix(term, "workspace:")]))
					}
				}
				branch := children[0]
				if len(children) > 1 {
					branch = map[string]any{"intersection": map[string]any{"child": children}}
				}
				alternatives = append(alternatives, branch)
			}
			relations[permission] = modelIntersect(fromParent("member"), modelUnion(alternatives))
		}
		types = append(types, map[string]any{"type": mapping.Type, "relations": relations, "metadata": map[string]any{"relations": metadata}})
		resources[name] = mapping
	}
	return types, resources
}
