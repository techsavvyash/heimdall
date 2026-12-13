package resources

import (
	"context"
	"errors"
	"time"
	"unicode/utf8"

	"github.com/techsavvyash/heimdall/sdk/go/internal/contract"
)

type Runtime struct{ options Options }

func NewRuntime(options Options) (*Runtime, error) {
	if !validScope(options.Scope) || options.Store == nil || options.Graph.Has == nil ||
		options.Graph.Check == nil || options.Graph.Write == nil || options.Lookup == nil ||
		options.Definition == nil || options.Generation == nil || options.Member == nil ||
		options.Authorize == nil || options.Audit == nil || options.VerifyQuiescence == nil {
		return nil, contract.ErrInvalidArgument
	}
	if options.Now == nil {
		options.Now = time.Now
	}
	return &Runtime{options: options}, nil
}

func (r *Runtime) Ready(ctx context.Context) error {
	if ctx == nil {
		return contract.ErrInvalidArgument
	}
	return r.options.Store.ready(ctx)
}

func (r *Runtime) configured(resourceType string) (Definition, error) {
	value, ok := r.options.Definition(resourceType)
	if !ok || !ValidDefinition(value, resourceType) {
		return Definition{}, contract.ErrInvalidArgument
	}
	return value, nil
}

func (r *Runtime) now() (int64, error) {
	value := r.options.Now().UnixMilli()
	if !timestamp(value) {
		return 0, contract.ErrUnavailable
	}
	return value, nil
}

func dependencyError(ctx context.Context, err error) error {
	if cancel := contract.CheckCancellation(ctx); cancel != nil {
		return cancel
	}
	if err == nil {
		return nil
	}
	var coded *contract.Error
	if errors.As(err, &coded) {
		return contract.NewError(coded.Code, coded.OperationID)
	}
	return contract.ErrUnavailable
}

func (r *Runtime) current(ctx context.Context, ref ResourceRef) (string, error) {
	value, err := r.options.Lookup(ctx, ref)
	if err = dependencyError(ctx, err); err != nil {
		return "", err
	}
	if value != "" && !token(value, 128) {
		return "", contract.ErrUnavailable
	}
	return value, nil
}

func (r *Runtime) lifetime(ctx context.Context, workspace, user string) (int64, error) {
	value, err := r.options.Generation(ctx, workspace, user)
	if err = dependencyError(ctx, err); err != nil {
		return 0, err
	}
	if value == 0 {
		return 0, contract.ErrForbidden
	}
	if !generation(value) {
		return 0, contract.ErrUnavailable
	}
	present, err := r.options.Member(ctx, workspace, user)
	if err = dependencyError(ctx, err); err != nil {
		return 0, err
	}
	if !present {
		return 0, contract.ErrForbidden
	}
	return value, nil
}

func (r *Runtime) gate(ctx context.Context, workspace string) (*gate, error) {
	value, err := r.options.Store.gate(ctx, r.options.Scope, workspace)
	if err != nil || value == nil {
		return nil, err
	}
	if value.blocked {
		return nil, contract.ErrUnavailable
	}
	if value.lifecycle != "active" {
		return nil, nil
	}
	return value, nil
}

func (r *Runtime) audit(ctx context.Context, operationID string, command Command, stage, actor string) error {
	status := "confirmed"
	if stage == "intent" {
		status = "dispatching"
	}
	notice := MutationAudit{
		OperationID: operationID, Action: "resource." + string(command.Kind), Stage: stage,
		Status: status, Resource: command.Resource, Actor: actor,
	}
	err := r.options.Audit(ctx, notice)
	if cancelled := contract.CheckCancellation(ctx); cancelled != nil {
		if stage == "intent" {
			return cancelled
		}
		return contract.NewError(contract.OutcomeUnknown, operationID)
	}
	if err != nil {
		return contract.NewError(contract.AuditUnavailable, operationID)
	}
	return nil
}

type expectedEdge struct {
	tuple   Tuple
	present bool
	change  bool
}

func expected(scope Scope, cmd Command, def Definition) []expectedEdge {
	ref := cmd.Resource
	edges := []expectedEdge{
		{tuple: parent(scope, ref, def), present: cmd.Kind != Retire, change: cmd.Kind == Initialize || cmd.Kind == Retire},
	}
	if cmd.Kind == Initialize && def.CreatorRelation != "" {
		edges = append(edges, expectedEdge{tuple: author(scope, ref, def, cmd.Actor), present: true, change: true})
	}
	if cmd.Relation != nil && cmd.EdgeSubject != nil {
		edges = append(edges, expectedEdge{
			tuple: edge(scope, ref, def, *cmd.Relation, *cmd.EdgeSubject), present: cmd.Kind != Revoke, change: true,
		})
	}
	return edges
}

func (r *Runtime) matches(ctx context.Context, tuple Tuple, evaluated bool) (bool, error) {
	if err := contract.CheckCancellation(ctx); err != nil {
		return false, err
	}
	read := r.options.Graph.Has
	if evaluated {
		read = r.options.Graph.Check
	}
	value, err := read(ctx, tuple)
	return value, dependencyError(ctx, err)
}

func (r *Runtime) readback(ctx context.Context, edges []expectedEdge) error {
	for _, edge := range edges {
		present, err := r.matches(ctx, edge.tuple, false)
		if err != nil {
			return err
		}
		if present != edge.present {
			return contract.ErrUnavailable
		}
	}
	return nil
}

func (r *Runtime) plan(ctx context.Context, edges []expectedEdge, fresh bool) ([]Tuple, []Tuple, error) {
	var writes, deletes []Tuple
	for _, edge := range edges {
		present, err := r.matches(ctx, edge.tuple, false)
		if err != nil {
			return nil, nil, err
		}
		if fresh && present {
			return nil, nil, contract.ErrConflict
		}
		if !edge.change && present != edge.present {
			return nil, nil, contract.ErrUnavailable
		}
		if edge.change && present != edge.present {
			if edge.present {
				writes = append(writes, edge.tuple)
			} else {
				deletes = append(deletes, edge.tuple)
			}
		}
	}
	return writes, deletes, nil
}

func (r *Runtime) Evaluate(ctx context.Context, ref ResourceRef, evaluatePolicy func(Consult) (bool, error)) (bool, error) {
	if ctx == nil || !validRef(ref) || evaluatePolicy == nil {
		return false, contract.ErrInvalidArgument
	}
	def, err := r.configured(ref.Type)
	if err != nil {
		return false, err
	}
	instant, err := r.now()
	if err != nil {
		return false, err
	}
	before, err := r.gate(ctx, ref.WorkspaceID)
	if err != nil || before == nil {
		return false, err
	}
	incarnation, err := r.current(ctx, ref)
	if err != nil || incarnation == "" {
		return false, err
	}
	resource := Incarnation{ResourceRef: ref, Incarnation: incarnation}
	scope := r.options.Scope
	record, err := r.options.Store.incarnation(ctx, scope, resource)
	if err != nil || record == nil || record.retired {
		return false, err
	}
	if record.pin != layoutPin(scope, ref.WorkspaceID, def) || (def.CreatorRelation == "") != (record.creator == "") {
		return false, contract.ErrUnavailable
	}
	present, err := r.matches(ctx, parent(scope, resource, def), false)
	if err != nil {
		return false, err
	}
	if !present {
		return false, contract.ErrUnavailable
	}
	consult := Consult{Resource: resource, NowMillis: instant, CreatorRelation: def.CreatorRelation, Relation: func(relation, user string, lifetime int64, historical bool) (bool, error) {
		return r.relation(ctx, resource, def, record, relation, user, lifetime, instant, historical)
	}}
	allowed, err := evaluatePolicy(consult)
	if err = dependencyError(ctx, err); err != nil {
		return false, err
	}
	if allowed {
		latest, err := r.current(ctx, ref)
		if err != nil || latest != incarnation {
			return false, err
		}
	}
	after, err := r.gate(ctx, ref.WorkspaceID)
	if err != nil {
		return false, err
	}
	if after == nil || after.revision != before.revision {
		return false, contract.ErrUnavailable
	}
	return allowed, nil
}

// Resolve proves that an immutable task target still identifies an accessible resource incarnation.
func (r *Runtime) Resolve(ctx context.Context, workspace, kind, incarnation string) (*ResourceRef, error) {
	if ctx == nil || !validRef(ResourceRef{WorkspaceID: workspace, Type: kind, ID: incarnation}) {
		return nil, contract.ErrInvalidArgument
	}
	if _, err := r.configured(kind); err != nil {
		return nil, err
	}
	if active, err := r.gate(ctx, workspace); err != nil || active == nil {
		return nil, err
	}
	id, err := r.options.Store.businessID(ctx, r.options.Scope, workspace, kind, incarnation)
	if err != nil || id == "" {
		return nil, err
	}
	ref := ResourceRef{WorkspaceID: workspace, Type: kind, ID: id}
	matches, err := r.Evaluate(ctx, ref, func(consult Consult) (bool, error) {
		return consult.Resource.Incarnation == incarnation, nil
	})
	if err != nil || !matches {
		return nil, err
	}
	return &ref, nil
}

func (r *Runtime) relation(
	ctx context.Context, ref Incarnation, def Definition, record *incarnationRow,
	relation, user string, lifetime, instant int64, historical bool,
) (bool, error) {
	mapping, ok := def.Relations[relation]
	if !ok || !canonicalUser(user) {
		return false, contract.ErrInvalidArgument
	}
	scope := r.options.Scope
	if historical {
		if relation != def.CreatorRelation || record.creator == "" {
			return false, contract.ErrInvalidArgument
		}
		present, err := r.matches(ctx, author(scope, ref, def, record.creator), false)
		if err != nil {
			return false, err
		}
		if !present {
			return false, contract.ErrUnavailable
		}
		if user == record.creator {
			return true, nil
		}
		return r.matches(ctx, author(scope, ref, def, user), false)
	}
	if !generation(lifetime) {
		return false, contract.ErrInvalidArgument
	}
	subject := generationSubject(scope, ref.WorkspaceID, user, lifetime)
	if mapping.Kind == "workspace_members" {
		subject = workspaceMembers(ref.WorkspaceID)
	}
	assignment, err := r.options.Store.assignment(ctx, scope, ref, relation, subject)
	if err != nil || assignment == nil || (assignment.expiresAt != nil && instant >= *assignment.expiresAt) {
		return false, err
	}
	present, err := r.matches(ctx, edge(scope, ref, def, relation, subject), false)
	if err != nil || !present || mapping.Kind == "user" {
		return present, err
	}
	return r.matches(ctx, edge(scope, ref, def, relation, user), true)
}

func operationReceipt(operation *operation) (Receipt, error) {
	if operation.state != "completed" {
		return Receipt{}, contract.NewError(contract.OutcomeUnknown, operation.operationID)
	}
	return Receipt{OperationID: operation.operationID, Status: "confirmed"}, nil
}

func (r *Runtime) Mutate(ctx context.Context, ref ResourceRef, request Mutation) (Receipt, error) {
	if ctx == nil || !validRef(ref) || !validKind(request.Kind) || !token(request.Incarnation, 128) ||
		!canonicalUser(request.Actor) || !validProof(request.IdempotencyKey, 256) ||
		(request.ExpiresAt != nil && !timestamp(*request.ExpiresAt)) {
		return Receipt{}, contract.ErrInvalidArgument
	}
	if request.ExpiresAt != nil {
		expires := *request.ExpiresAt
		request.ExpiresAt = &expires
	}
	def, err := r.configured(ref.Type)
	if err != nil {
		return Receipt{}, err
	}
	if err := validateMutation(request, def); err != nil {
		return Receipt{}, err
	}

	scope := r.options.Scope
	operationID := operationKey(scope, request)
	layout := layoutPin(scope, ref.WorkspaceID, def)
	binding := operationPin(scope, layout)
	fingerprint := requestDigest(operationID, ref, request, binding)
	prior, err := r.options.Store.find(ctx, scope, operationID, "")
	if err != nil {
		return Receipt{}, err
	}
	if prior != nil {
		if prior.requestDigest != fingerprint {
			return Receipt{}, contract.ErrConflict
		}
		if err := validateCommand(prior.command, scope, def); err != nil {
			return Receipt{}, err
		}
		return operationReceipt(prior)
	}
	if request.ExpiresAt != nil {
		instant, err := r.now()
		if err != nil {
			return Receipt{}, err
		}
		if *request.ExpiresAt <= instant {
			return Receipt{}, contract.ErrInvalidArgument
		}
	}
	before, err := r.gate(ctx, ref.WorkspaceID)
	if err != nil {
		return Receipt{}, err
	}
	if before == nil {
		return Receipt{}, contract.ErrForbidden
	}

	command, err := r.prepare(ctx, ref, request, def, layout, binding)
	if err != nil {
		return Receipt{}, err
	}
	edges := expected(scope, command, def)
	allowed, err := r.options.Authorize(ctx, command)
	if err = dependencyError(ctx, err); err != nil {
		return Receipt{}, err
	}
	if !allowed {
		return Receipt{}, contract.ErrForbidden
	}
	writes, deletes, err := r.plan(ctx, edges, request.Kind == Initialize)
	if err != nil {
		return Receipt{}, err
	}
	if err := r.audit(ctx, operationID, command, "intent", command.Actor); err != nil {
		return Receipt{}, err
	}

	claimed, op, err := r.options.Store.reserve(ctx, scope, before.revision, operationID, fingerprint, command)
	if err != nil {
		if errors.Is(err, contract.ErrOutcomeUnknown) {
			return Receipt{}, contract.NewError(contract.OutcomeUnknown, operationID)
		}
		return Receipt{}, err
	}
	if !claimed {
		return operationReceipt(op)
	}
	if len(writes)+len(deletes) > 0 {
		if err := contract.CheckCancellation(ctx); err != nil {
			return Receipt{}, contract.NewError(contract.OutcomeUnknown, operationID)
		}
		if err := dependencyError(ctx, r.options.Graph.Write(ctx, writes, deletes)); err != nil {
			return Receipt{}, contract.NewError(contract.OutcomeUnknown, operationID)
		}
	}
	if err := r.readback(ctx, edges); err != nil {
		return Receipt{}, contract.NewError(contract.OutcomeUnknown, operationID)
	}
	if err := r.options.Store.confirm(ctx, scope, op, nil); err != nil {
		return Receipt{}, contract.NewError(contract.OutcomeUnknown, operationID)
	}
	if err := r.audit(ctx, operationID, command, "completion", command.Actor); err != nil {
		return Receipt{}, err
	}
	if err := r.options.Store.complete(ctx, scope, op); err != nil {
		return Receipt{}, contract.NewError(contract.OutcomeUnknown, operationID)
	}
	return Receipt{OperationID: operationID, Status: "confirmed"}, nil
}

func validateMutation(request Mutation, def Definition) error {
	mapping, exists := def.Relations[request.Relation]
	relationChange := request.Kind == Grant || request.Kind == Revoke
	if relationChange {
		if !exists || request.Relation == def.CreatorRelation ||
			(mapping.Kind == "user" && !canonicalUser(request.Target)) ||
			(mapping.Kind == "workspace_members" && request.Target != "") {
			return contract.ErrInvalidArgument
		}
	} else if request.Relation != "" || request.Target != "" {
		return contract.ErrInvalidArgument
	}
	if request.ExpiresAt != nil && request.Kind != Grant && (request.Kind != Initialize || def.CreatorRelation == "") {
		return contract.ErrInvalidArgument
	}
	return nil
}

func (r *Runtime) prepare(ctx context.Context, ref ResourceRef, request Mutation, def Definition, layout, binding string) (Command, error) {
	actorGeneration, err := r.lifetime(ctx, ref.WorkspaceID, request.Actor)
	if err != nil {
		return Command{}, err
	}
	current, err := r.current(ctx, ref)
	if err != nil {
		return Command{}, err
	}
	if current != request.Incarnation {
		return Command{}, contract.ErrForbidden
	}
	scope := r.options.Scope
	resource := Incarnation{ResourceRef: ref, Incarnation: request.Incarnation}
	record, err := r.options.Store.incarnation(ctx, scope, resource)
	if err != nil {
		return Command{}, err
	}
	if request.Kind == Initialize {
		if record != nil {
			return Command{}, contract.ErrConflict
		}
	} else {
		if record == nil || record.retired {
			return Command{}, contract.ErrForbidden
		}
		if record.pin != layout {
			return Command{}, contract.ErrUnavailable
		}
	}

	mapping := def.Relations[request.Relation]
	command := Command{
		Resource: resource, Kind: request.Kind, Actor: request.Actor, ActorGeneration: actorGeneration,
		Target: stringPointer(request.Target), Relation: stringPointer(request.Relation),
		Manage: stringPointer(mapping.Manage), CreatorRelation: stringPointer(def.CreatorRelation),
		ExpiresAt: request.ExpiresAt, Pin: layout, OperationPin: binding,
	}
	switch {
	case request.Kind == Initialize && def.CreatorRelation != "":
		command.Relation = stringPointer(def.CreatorRelation)
		command.EdgeSubject = stringPointer(generationSubject(scope, ref.WorkspaceID, request.Actor, actorGeneration))
	case request.Target != "":
		targetGeneration, err := r.lifetime(ctx, ref.WorkspaceID, request.Target)
		if err != nil {
			return Command{}, err
		}
		command.TargetGeneration = &targetGeneration
		command.EdgeSubject = stringPointer(generationSubject(scope, ref.WorkspaceID, request.Target, targetGeneration))
	case mapping.Kind == "workspace_members":
		command.EdgeSubject = stringPointer(workspaceMembers(ref.WorkspaceID))
	}
	return command, validateCommand(command, scope, def)
}

func validProof(value string, max int) bool {
	return value != "" && len(value) <= max && utf8.ValidString(value)
}

func ValidRecoveryRequest(workspace, operationID, proof string) bool {
	return token(workspace, 128) && digestPattern.MatchString(operationID) && validProof(proof, 4096)
}

func (r *Runtime) Recover(ctx context.Context, workspace, operationID, operator, proof string) (Receipt, error) {
	if ctx == nil || !ValidRecoveryRequest(workspace, operationID, proof) || !canonicalUser(operator) {
		return Receipt{}, contract.ErrInvalidArgument
	}
	scope := r.options.Scope
	op, err := r.options.Store.find(ctx, scope, operationID, workspace)
	if err != nil {
		return Receipt{}, err
	}
	if op == nil || op.command.Resource.WorkspaceID != workspace {
		return Receipt{}, contract.ErrNotFound
	}
	command := op.command
	def, err := r.configured(command.Resource.Type)
	if err != nil {
		return Receipt{}, err
	}
	if err := validateCommand(command, scope, def); err != nil {
		return Receipt{}, err
	}
	recovery := RecoveryContext{Scope: scope, OperationID: operationID, GateRevision: op.gateRevision,
		Operator: operator, Resource: command.Resource, Kind: command.Kind}
	verified, err := r.options.VerifyQuiescence(ctx, recovery, proof)
	if err = dependencyError(ctx, err); err != nil {
		return Receipt{}, err
	}
	if !verified {
		return Receipt{}, contract.ErrUnavailable
	}
	if op.state == "completed" {
		return operationReceipt(op)
	}
	// Graph state can describe a prior write's result only after independent quiescence proof.
	if err := r.readback(ctx, expected(scope, command, def)); err != nil {
		return Receipt{}, err
	}
	hash := hashText(proof)
	if err := r.options.Store.confirm(ctx, scope, op, &hash); err != nil {
		return Receipt{}, err
	}
	if err := r.audit(ctx, operationID, command, "recovery", operator); err != nil {
		return Receipt{}, err
	}
	if err := r.options.Store.complete(ctx, scope, op); err != nil {
		return Receipt{}, err
	}
	return Receipt{OperationID: operationID, Status: "confirmed"}, nil
}
