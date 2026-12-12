package rolepolicy

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"regexp"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

const maxAssignments = 256

var roleIDPattern = regexp.MustCompile(`^role_[a-f0-9]{32}$`)
var permPattern = regexp.MustCompile(`^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$`)

type Service struct {
	definition Definition
	ports      Ports
	defaults   map[string]map[string]bool
	allowed    []string
}

func ValidateDefinition(scope Scope, definition Definition) error {
	if !validScope(scope) || !validBinding(definition.Binding) || definition.Mapping.Adjustments == nil ||
		definition.Mapping.CustomPermissions == nil {
		return contract.ErrInvalidArgument
	}
	return nil
}

func New(definition Definition, ports Ports) (*Service, error) {
	if !validBinding(definition.Binding) || definition.Mapping.Adjustments == nil || definition.Mapping.CustomPermissions == nil ||
		ports.Store == nil || ports.Authorize == nil || ports.Generation == nil || ports.HasRole == nil || ports.CanGrant == nil ||
		ports.Apply == nil || ports.Matches == nil || ports.Audit == nil || ports.VerifyQuiescence == nil {
		return nil, contract.ErrInvalidArgument
	}
	mapping := contract.RolePolicyMapping{
		Adjustments:       map[string]map[string]contract.RoleAdjustmentMapping{},
		CustomPermissions: maps.Clone(definition.Mapping.CustomPermissions),
		AssignmentRoles:   append([]string{}, definition.Mapping.AssignmentRoles...),
	}
	defaults := map[string]map[string]bool{}
	for role, pairs := range definition.Mapping.Adjustments {
		mapping.Adjustments[role] = maps.Clone(pairs)
		defaults[role] = map[string]bool{}
		for permission, adjustment := range pairs {
			defaults[role][permission] = adjustment.Default
		}
	}
	definition.Mapping = mapping
	return &Service{definition: definition, ports: ports, defaults: defaults, allowed: slices.Sorted(maps.Keys(mapping.CustomPermissions))}, nil
}

func validLabel(value string) bool {
	const spaces = "\u0009\u000A\u000B\u000C\u000D\u0020\u00A0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF"
	if value == "" || !utf8.ValidString(value) || utf8.RuneCountInString(value) > 128 || strings.Trim(value, spaces) != value {
		return false
	}
	for _, r := range value {
		if r < 0x20 || (r >= 0x7f && r <= 0x9f) {
			return false
		}
	}
	return true
}
func validState(state *State) bool {
	if state == nil || state.Revision < 1 || state.Revision > maxRevision || state.Switches == nil ||
		state.Defaults == nil || state.Mapping.Adjustments == nil || state.Mapping.CustomPermissions == nil || state.Roles == nil || len(state.Roles) > contract.MaxCustomRoles {
		return false
	}
	ids, labels := map[string]bool{}, map[string]bool{}
	for _, role := range state.Roles {
		if !roleIDPattern.MatchString(role.ID) || !validLabel(role.Name) || ids[role.ID] || labels[role.Name] ||
			role.Permissions == nil || len(role.Permissions) > contract.MaxCustomPermissions ||
			role.Assignments == nil || len(role.Assignments) > maxAssignments {
			return false
		}
		ids[role.ID], labels[role.Name] = true, true
		for i, permission := range role.Permissions {
			if len(permission) > 128 || !permPattern.MatchString(permission) ||
				(i > 0 && role.Permissions[i-1] >= permission) {
				return false
			}
		}
		for hash, generation := range role.Assignments {
			if !digestPattern.MatchString(hash) || generation < 1 || generation > maxRevision {
				return false
			}
		}
	}
	for _, pairs := range []map[string]map[string]bool{state.Defaults, state.Switches} {
		for role, policy := range pairs {
			if !token(role, 64) || policy == nil {
				return false
			}
			for permission := range policy {
				if len(permission) > 128 || !permPattern.MatchString(permission) {
					return false
				}
			}
		}
	}
	return true
}

func check(ctx context.Context, scope Scope, actor string) error {
	if ctx == nil || !validScope(scope) {
		return contract.ErrInvalidArgument
	}
	if err := contract.CheckCancellation(ctx); err != nil {
		return err
	}
	_, err := contract.DecodeIdentity(actor)
	return err
}
func (s *Service) generation(ctx context.Context, scope Scope, user string) (int64, error) {
	generation, err := s.ports.Generation(ctx, scope, user)
	if err == nil && (generation < 0 || generation > maxRevision) {
		return 0, contract.ErrUnavailable
	}
	return generation, err
}
func (s *Service) authorize(ctx context.Context, scope Scope, auth Authorization, operator bool) error {
	allowed, err := s.ports.Authorize(ctx, scope, auth)
	if err != nil {
		return err
	}
	if !allowed {
		return contract.ErrForbidden
	}
	if !operator {
		generation, err := s.generation(ctx, scope, auth.Actor)
		if err != nil {
			return err
		}
		if generation == 0 {
			return contract.ErrForbidden
		}
	}
	return nil
}
func (s *Service) grant(ctx context.Context, scope Scope, actor string, permissions []string) error {
	for _, permission := range permissions {
		allowed, err := s.ports.CanGrant(ctx, scope, actor, permission)
		if err != nil {
			return err
		}
		if !allowed {
			return contract.ErrForbidden
		}
	}
	return nil
}
func (s *Service) audit(ctx context.Context, scope Scope, event Audit) error {
	err := s.ports.Audit(ctx, scope, event)
	if err != nil && !errors.Is(err, contract.ErrCancelled) && !errors.Is(err, contract.ErrDeadlineExceeded) {
		return contract.ErrAuditUnavailable
	}
	return err
}
func (s *Service) Read(ctx context.Context, scope Scope, actor string) (ReadResult, error) {
	if err := check(ctx, scope, actor); err != nil {
		return ReadResult{}, err
	}
	auth := Authorization{Action: Read, Actor: actor}
	snap, err := s.ports.Store.Load(ctx, scope)
	if err != nil {
		return ReadResult{}, err
	}
	if snap.Blocked || snap.State == nil || snap.Binding == nil || *snap.Binding != s.definition.Binding {
		return ReadResult{}, contract.ErrUnavailable
	}
	if err := s.authorize(ctx, scope, auth, false); err != nil {
		if errors.Is(err, contract.ErrForbidden) {
			if err := s.audit(ctx, scope, Audit{Authorization: auth, Phase: "denied"}); err != nil {
				return ReadResult{}, err
			}
		}
		return ReadResult{}, err
	}
	result := ReadResult{
		Revision: snap.State.Revision, Switches: map[string]map[string]Switch{}, Roles: []Role{},
		AllowedCustomPermissions: append([]string{}, s.allowed...),
		CustomAssignmentRoles:    append([]string{}, s.definition.Mapping.AssignmentRoles...),
	}
	for role, pairs := range s.definition.Mapping.Adjustments {
		result.Switches[role] = map[string]Switch{}
		for permission, adjustment := range pairs {
			enabled, overridden := snap.State.Switches[role][permission]
			if !overridden {
				enabled = adjustment.Default
			}
			result.Switches[role][permission] = Switch{Default: adjustment.Default, Enabled: enabled, Overridden: overridden}
		}
	}
	for _, role := range snap.State.Roles {
		role.Permissions = append([]string{}, role.Permissions...)
		result.Roles = append(result.Roles, role.Role)
	}
	if err := s.audit(ctx, scope, Audit{Authorization: auth, Phase: "allowed"}); err != nil {
		return ReadResult{}, err
	}
	current, err := s.ports.Store.Load(ctx, scope)
	if err != nil {
		return ReadResult{}, err
	}
	if current.WorkspaceRevision != snap.WorkspaceRevision {
		return ReadResult{}, contract.ErrUnavailable
	}
	return result, nil
}

type plan func(*State, *[]Change, string) (string, error)

func clonePairs(pairs map[string]map[string]bool) map[string]map[string]bool {
	out := make(map[string]map[string]bool, len(pairs))
	for role, permissions := range pairs {
		out[role] = maps.Clone(permissions)
	}
	return out
}
func cloneState(state *State) State {
	roles := make([]roleRecord, len(state.Roles))
	for index, role := range state.Roles {
		role.Permissions = slices.Clone(role.Permissions)
		role.Assignments = maps.Clone(role.Assignments)
		roles[index] = role
	}
	return State{Revision: state.Revision, Switches: clonePairs(state.Switches), Defaults: clonePairs(state.Defaults), Mapping: state.Mapping, Roles: roles}
}
func (s *Service) execute(ctx context.Context, scope Scope, auth Authorization, request Request, payload []any, plan plan) (Receipt, error) {
	return s.executeRequest(ctx, scope, auth, request, "", payload, plan)
}
func (s *Service) executeRequest(ctx context.Context, scope Scope, auth Authorization, request Request, proof string, payload []any, plan plan) (Receipt, error) {
	if err := check(ctx, scope, auth.Actor); err != nil {
		return Receipt{}, err
	}
	initial := auth.Action == Initialize
	if !token(request.IdempotencyKey, 128) || (!initial && (request.ExpectedRevision < 1 || request.ExpectedRevision > maxRevision)) {
		return Receipt{}, contract.ErrInvalidArgument
	}
	id := digest("heimdall.role.operation.v1|" + scopeKey(scope) + "|" + request.IdempotencyKey)
	actorHash := digest(auth.Actor)
	raw, _ := json.Marshal(append([]any{auth.Action, actorHash, request.ExpectedRevision}, payload...))
	fingerprint := digest(string(raw))
	replay := func() (*Receipt, error) {
		prior, err := s.ports.Store.Find(ctx, scope, id)
		if err != nil || prior == nil {
			return nil, err
		}
		if prior.Operation.Digest != fingerprint || prior.Operation.ActorHash != actorHash {
			return nil, contract.ErrConflict
		}
		if prior.Receipt == nil {
			return nil, contract.NewError(contract.OutcomeUnknown, id)
		}
		return prior.Receipt, nil
	}
	if receipt, err := replay(); err != nil || receipt != nil {
		if receipt != nil {
			return *receipt, nil
		}
		return Receipt{}, err
	}

	operation, err := s.reserve(ctx, scope, auth, request, plan, id, fingerprint, actorHash, proof)
	if err != nil {
		if errors.Is(err, contract.ErrConflict) || errors.Is(err, contract.ErrUnavailable) {
			won, replayErr := replay()
			if replayErr != nil {
				return Receipt{}, replayErr
			}
			if won != nil {
				return *won, nil
			}
		}
		if errors.Is(err, contract.ErrConflict) || errors.Is(err, contract.ErrForbidden) {
			if err := s.audit(ctx, scope, Audit{Authorization: auth, Phase: "denied", OperationID: id}); err != nil {
				return Receipt{}, err
			}
		}
		return Receipt{}, err
	}
	unknown := contract.NewError(contract.OutcomeUnknown, id)
	writes := []Change{}
	for _, change := range operation.Changes {
		if change.Before != change.Present {
			writes = append(writes, change)
		}
	}
	if err := s.apply(ctx, scope, operation, writes); err != nil {
		return Receipt{}, unknown
	}
	if len(operation.Changes) != 0 {
		matched, err := s.ports.Matches(ctx, scope, operation.Binding, operation.Changes)
		if err != nil || !matched {
			return Receipt{}, unknown
		}
	}
	if err := s.audit(ctx, scope, Audit{Authorization: auth, Phase: "confirmed", OperationID: id}); err != nil {
		return Receipt{}, unknown
	}
	receipt, err := s.ports.Store.Finish(ctx, scope, operation, "confirmed")
	if err != nil {
		return Receipt{}, unknown
	}
	return receipt, nil
}

func (s *Service) reserve(ctx context.Context, scope Scope, auth Authorization, request Request, plan plan, id, fingerprint, actorHash, proof string) (Operation, error) {
	initial, migrating := auth.Action == Initialize, auth.Action == Migrate
	load := s.ports.Store.Load
	if initial || migrating {
		load = s.ports.Store.LoadMaintenance
	}
	snap, err := load(ctx, scope)
	if err != nil {
		return Operation{}, err
	}
	if snap.Blocked {
		return Operation{}, contract.ErrUnavailable
	}
	next := State{Switches: map[string]map[string]bool{}, Defaults: clonePairs(s.defaults), Mapping: s.definition.Mapping, Roles: []roleRecord{}}
	if initial {
		if snap.State != nil {
			return Operation{}, contract.ErrConflict
		}
	} else {
		if snap.State == nil || snap.Binding == nil {
			return Operation{}, contract.ErrUnavailable
		}
		if migrating {
			if snap.Binding.StoreID != s.definition.Binding.StoreID || snap.Binding.ManifestVersion >= s.definition.Binding.ManifestVersion {
				return Operation{}, contract.ErrConflict
			}
		} else if *snap.Binding != s.definition.Binding {
			return Operation{}, contract.ErrUnavailable
		}
		next = cloneState(snap.State)
		if request.ExpectedRevision != next.Revision || next.Revision >= maxRevision {
			return Operation{}, contract.ErrConflict
		}
	}
	if err := s.authorize(ctx, scope, auth, initial || migrating); err != nil {
		return Operation{}, err
	}
	if migrating {
		proved, err := s.ports.VerifyQuiescence(ctx, scope, *snap.Binding, id, proof)
		if err != nil {
			return Operation{}, err
		}
		if !proved {
			return Operation{}, contract.ErrUnavailable
		}
	}
	next.Revision++
	changes := []Change{}
	selected, err := plan(&next, &changes, id)
	if err != nil {
		return Operation{}, err
	}
	if !validState(&next) || len(changes) > 100 {
		return Operation{}, contract.ErrInvalidArgument
	}
	operation := Operation{
		ID: id, Digest: fingerprint, Binding: s.definition.Binding, ActorHash: actorHash, Action: auth.Action,
		BaseRevision: next.Revision - 1, Next: next, Changes: changes, RoleID: selected,
	}
	if migrating {
		operation.PreviousBinding = snap.Binding
	}
	if err := s.audit(ctx, scope, Audit{Authorization: auth, Phase: "allowed", OperationID: id}); err != nil {
		return Operation{}, err
	}
	if err := contract.CheckCancellation(ctx); err != nil {
		return Operation{}, err
	}
	return operation, s.ports.Store.Begin(ctx, scope, snap.WorkspaceRevision, operation)
}

func (s *Service) Recover(ctx context.Context, scope Scope, actor, id, proof string) (Receipt, error) {
	if err := check(ctx, scope, actor); err != nil {
		return Receipt{}, err
	}
	if !digestPattern.MatchString(id) || !token(proof, 128) {
		return Receipt{}, contract.ErrInvalidArgument
	}
	auth := Authorization{Action: Recover, Actor: actor}
	if err := s.authorize(ctx, scope, auth, true); err != nil {
		return Receipt{}, err
	}
	entry, err := s.ports.Store.Find(ctx, scope, id)
	if err != nil {
		return Receipt{}, err
	}
	if entry == nil {
		return Receipt{}, contract.ErrNotFound
	}
	if entry.Receipt != nil {
		return *entry.Receipt, nil
	}
	op := entry.Operation
	if op.Binding != s.definition.Binding {
		return Receipt{}, contract.ErrUnavailable
	}
	quiet, err := s.ports.VerifyQuiescence(ctx, scope, op.Binding, id, proof)
	if err != nil {
		return Receipt{}, err
	}
	if !quiet {
		return Receipt{}, contract.ErrUnavailable
	}
	if op.PreviousBinding != nil {
		quiet, err := s.ports.VerifyQuiescence(ctx, scope, *op.PreviousBinding, id, proof)
		if err != nil {
			return Receipt{}, err
		}
		if !quiet {
			return Receipt{}, contract.ErrUnavailable
		}
	}
	matched, err := s.ports.Matches(ctx, scope, op.Binding, op.Changes)
	if err != nil {
		return Receipt{}, err
	}
	status := "confirmed"
	if !matched {
		original := slices.Clone(op.Changes)
		for index := range original {
			original[index].Present = original[index].Before
		}
		originalBinding := op.Binding
		if op.PreviousBinding != nil {
			originalBinding = *op.PreviousBinding
		}
		matched, err = s.ports.Matches(ctx, scope, originalBinding, original)
		if err != nil {
			return Receipt{}, err
		}
		if !matched {
			return Receipt{}, contract.ErrUnavailable
		}
		status = "failed"
	}
	if err := s.audit(ctx, scope, Audit{Authorization: auth, Phase: status, OperationID: id, Recovery: true}); err != nil {
		return Receipt{}, err
	}
	return s.ports.Store.Finish(ctx, scope, op, status)
}

func (s *Service) Preview(ctx context.Context, scope Scope, actor string) (MigrationPreview, error) {
	if err := check(ctx, scope, actor); err != nil {
		return MigrationPreview{}, err
	}
	auth := Authorization{Action: Preview, Actor: actor}
	if err := s.authorize(ctx, scope, auth, true); err != nil {
		return MigrationPreview{}, err
	}
	snapshot, err := s.ports.Store.LoadMaintenance(ctx, scope)
	if err != nil {
		return MigrationPreview{}, err
	}
	if snapshot.Blocked || snapshot.State == nil || snapshot.Binding == nil {
		return MigrationPreview{}, contract.ErrUnavailable
	}
	state := snapshot.State
	preview := MigrationPreview{
		Previous: *snapshot.Binding, Candidate: s.definition.Binding, Revision: state.Revision,
		AffectedRoles: []AffectedRole{}, RemovedAdjustments: []AffectedAdjustment{}, ChangedDefaults: []ChangedDefault{},
	}
	for _, role := range state.Roles {
		removed := []string{}
		for _, permission := range role.Permissions {
			if !slices.Contains(s.allowed, permission) {
				removed = append(removed, permission)
			}
		}
		if len(s.allowed) == 0 || len(removed) != 0 {
			preview.AffectedRoles = append(preview.AffectedRoles, AffectedRole{role.ID, len(role.Assignments), removed})
		}
	}
	for _, role := range slices.Sorted(maps.Keys(state.Defaults)) {
		for _, permission := range slices.Sorted(maps.Keys(state.Defaults[role])) {
			if _, ok := s.defaults[role][permission]; !ok {
				preview.RemovedAdjustments = append(preview.RemovedAdjustments, AffectedAdjustment{role, permission})
			}
		}
	}
	for _, role := range slices.Sorted(maps.Keys(s.defaults)) {
		for _, permission := range slices.Sorted(maps.Keys(s.defaults[role])) {
			enabled := s.defaults[role][permission]
			_, overridden := state.Switches[role][permission]
			previous, existed := state.Defaults[role][permission]
			if !overridden && (!existed || previous != enabled) {
				preview.ChangedDefaults = append(preview.ChangedDefaults, ChangedDefault{AffectedAdjustment{role, permission}, enabled})
			}
		}
	}
	if err := s.audit(ctx, scope, Audit{Authorization: auth, Phase: "allowed"}); err != nil {
		return MigrationPreview{}, err
	}
	return preview, nil
}
