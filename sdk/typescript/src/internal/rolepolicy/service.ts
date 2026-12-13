import { checkCancellation, HeimdallError } from "../errors.js";
import { decodeIdentity } from "../identity-encoding.js";
import { maxCustomPermissions, maxCustomRoles } from "./compile.js";
import {
  assignmentTuple,
  customRole,
  digest,
  hexDigest,
  positive,
  sameBinding,
  scopeKey,
  token,
  validBinding,
  validScope,
  workspace,
} from "./tuples.js";
import type {
  Adjustment,
  Assignment,
  Audit,
  Authorization,
  Change,
  CustomRole,
  Definition,
  Initialization,
  Migration,
  MigrationPreview,
  Operation,
  Ports,
  ReadResult,
  Receipt,
  Request,
  Retirement,
  RoleUpdate,
  Scope,
  Tuple,
  Snapshot,
  State,
} from "./types.js";

const invalid = (): never => {
  throw new HeimdallError("invalid_argument");
};
const unavailable = (): never => {
  throw new HeimdallError("unavailable");
};
const forbidden = (): never => {
  throw new HeimdallError("forbidden");
};
const conflict = (): never => {
  throw new HeimdallError("conflict");
};
const roleId = (value: string) =>
  typeof value === "string" && /^role_[a-f0-9]{32}$/.test(value) && value.length === 37;
const permissionName = (value: string) =>
  typeof value === "string" &&
  value.length <= 128 &&
  /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*(?![\s\S])/.test(value);

function hasControlCharacter(value: string): boolean {
  for (const character of value) {
    const code = character.charCodeAt(0);
    if (code < 32 || (code >= 127 && code <= 159)) return true;
  }
  return false;
}
function name(value: string): string {
  if (
    typeof value !== "string" ||
    !value.isWellFormed() ||
    !value.length ||
    [...value].length > 128 ||
    value.trim() !== value ||
    hasControlCharacter(value)
  )
    return invalid();
  return value;
}

const maxAssignments = 256;
function own<T>(map: Record<string, T> | undefined, key: string): T | undefined {
  return map && Object.hasOwn(map, key) ? map[key] : undefined;
}
function switchValue(state: State, role: string, permission: string): boolean | undefined {
  return own(own(state.switches, role), permission);
}

export function validState(state: State): boolean {
  if (
    !state ||
    !positive(state.revision) ||
    !state.switches ||
    typeof state.switches !== "object" ||
    !state.defaults ||
    !state.mapping ||
    !state.mapping.adjustments ||
    !state.mapping.customPermissions ||
    !Array.isArray(state.mapping.assignmentRoles) ||
    typeof state.defaults !== "object" ||
    !Array.isArray(state.roles) ||
    state.roles.length > maxCustomRoles
  )
    return false;
  const ids = new Set<string>();
  const labels = new Set<string>();
  for (const role of state.roles) {
    if (
      !role ||
      !roleId(role.id) ||
      ids.has(role.id) ||
      labels.has(role.name) ||
      !Array.isArray(role.permissions) ||
      role.permissions.length > maxCustomPermissions ||
      role.permissions.some(
        (p, index) => !permissionName(p) || (index > 0 && role.permissions[index - 1]! >= p),
      ) ||
      !role.assignments ||
      Array.isArray(role.assignments) ||
      typeof role.assignments !== "object" ||
      Object.keys(role.assignments).length > maxAssignments ||
      Object.entries(role.assignments).some(
        ([key, generation]) => !hexDigest(key) || !positive(generation),
      )
    )
      return false;
    try {
      name(role.name);
    } catch {
      return false;
    }
    ids.add(role.id);
    labels.add(role.name);
  }
  for (const map of [state.defaults, state.switches]) {
    if (Array.isArray(map)) return false;
    for (const [r, entries] of Object.entries(map)) {
      if (
        !token(r, 64) ||
        !entries ||
        Array.isArray(entries) ||
        typeof entries !== "object" ||
        Object.entries(entries).some(
          ([p, enabled]) => !permissionName(p) || typeof enabled !== "boolean",
        )
      )
        return false;
    }
  }
  return true;
}

export function createRolePolicy(definition: Definition, ports: Ports) {
  if (
    !validBinding(definition.binding) ||
    !definition.mapping ||
    !ports.store ||
    [
      ports.authorize,
      ports.generation,
      ports.hasRole,
      ports.canGrant,
      ports.apply,
      ports.matches,
      ports.audit,
      ports.verifyQuiescence,
    ].some((port) => typeof port !== "function")
  )
    return invalid();
  const { mapping, binding } = structuredClone(definition);
  const { store } = ports;
  const adjustments = mapping.adjustments;
  const defaults = Object.fromEntries(
    Object.entries(adjustments).map(([role, pairs]) => [
      role,
      Object.fromEntries(Object.entries(pairs).map(([p, value]) => [p, value.default])),
    ]),
  );
  const allowed = Object.keys(mapping.customPermissions).sort();

  function check(scope: Scope, actor: string, signal: AbortSignal) {
    if (!validScope(scope)) invalid();
    checkCancellation(signal);
    decodeIdentity(actor);
  }
  function policyPermissions(permissions: string[]): string[] {
    if (
      !Array.isArray(permissions) ||
      permissions.length > allowed.length ||
      permissions.some((p) => !allowed.includes(p)) ||
      new Set(permissions).size !== permissions.length
    )
      return invalid();
    return [...permissions].sort();
  }
  async function generation(scope: Scope, user: string, signal: AbortSignal) {
    const result = await ports.generation(scope, user, signal);
    if (result !== 0 && !positive(result)) return unavailable();
    return result;
  }
  async function audit(scope: Scope, event: Audit, signal: AbortSignal) {
    try {
      await ports.audit(scope, event, signal);
    } catch (error) {
      if (error instanceof HeimdallError && ["cancelled", "deadline_exceeded"].includes(error.code))
        throw error;
      throw new HeimdallError("audit_unavailable");
    }
  }
  async function authorize(
    scope: Scope,
    auth: Authorization,
    signal: AbortSignal,
    operator = false,
  ) {
    if (!(await ports.authorize(scope, auth, signal))) forbidden();
    if (!operator && !(await generation(scope, auth.actor, signal))) forbidden();
  }
  async function grant(scope: Scope, actor: string, permissions: string[], signal: AbortSignal) {
    for (const permission of permissions)
      if (!(await ports.canGrant(scope, actor, permission, signal))) forbidden();
  }
  function loadActive(snapshot: Snapshot): State {
    if (snapshot.blocked || !sameBinding(snapshot.binding, binding) || !snapshot.state)
      return unavailable();
    return snapshot.state;
  }

  async function read(scope: Scope, actor: string, signal: AbortSignal): Promise<ReadResult> {
    check(scope, actor, signal);
    const auth = { action: "read", actor } as const;
    try {
      const snap = await store.load(scope, signal);
      const state = loadActive(snap);
      await authorize(scope, auth, signal);
      const switches = Object.fromEntries(
        Object.entries(adjustments).map(([role, pairs]) => [
          role,
          Object.fromEntries(
            Object.entries(pairs).map(([permission, value]) => {
              const override = switchValue(state, role, permission);
              return [
                permission,
                {
                  default: value.default,
                  enabled: override ?? value.default,
                  overridden: override !== undefined,
                },
              ];
            }),
          ),
        ]),
      );
      await audit(scope, { ...auth, phase: "allowed" }, signal);
      if ((await store.load(scope, signal)).workspaceRevision !== snap.workspaceRevision)
        unavailable();
      return {
        revision: state.revision,
        switches,
        roles: state.roles.map(({ id, name, permissions }) => ({ id, name, permissions })),
        allowedCustomPermissions: [...allowed],
        customAssignmentRoles: [...mapping.assignmentRoles],
      };
    } catch (error) {
      if (error instanceof HeimdallError && error.code === "forbidden")
        await audit(scope, { ...auth, phase: "denied" }, signal);
      throw error;
    }
  }

  type Plan = (next: State, changes: Change[], id: string) => Promise<string | undefined>;
  async function execute(
    scope: Scope,
    auth: Authorization,
    request: Initialization & Partial<Request> & { proof?: string },
    payload: unknown[],
    signal: AbortSignal,
    plan: Plan,
  ): Promise<Receipt> {
    check(scope, auth.actor, signal);
    const initial = auth.action === "initialize";
    const migrating = auth.action === "migrate";
    const key = request.idempotencyKey;
    if (!token(key, 128) || (!initial && !positive(request.expectedRevision))) return invalid();
    const id = digest("heimdall.role.operation.v1|" + scopeKey(scope) + "|" + key);
    const actorHash = digest(auth.actor);
    const fingerprint = digest(
      JSON.stringify([auth.action, actorHash, request.expectedRevision ?? 0, ...payload]),
    );
    const replay = async (): Promise<Receipt | undefined> => {
      const prior = await store.find(scope, id, signal);
      if (!prior) return undefined;
      if (prior.operation.digest !== fingerprint || prior.operation.actorHash !== actorHash)
        return conflict();
      if (!prior.receipt) throw new HeimdallError("outcome_unknown", id);
      return prior.receipt;
    };
    const existing = await replay();
    if (existing) return existing;

    let operation: Operation;
    let snap: Snapshot;
    try {
      snap = await (initial || migrating
        ? store.loadMaintenance(scope, signal)
        : store.load(scope, signal));
      if (snap.blocked) return unavailable();
      if (initial && snap.state !== null) return conflict();
      if (!initial && (!snap.state || !snap.binding)) return unavailable();
      if (migrating) {
        if (
          snap.binding?.storeId !== binding.storeId ||
          snap.binding.manifestVersion >= binding.manifestVersion
        )
          return conflict();
      } else if (!initial && !sameBinding(snap.binding, binding)) return unavailable();
      const previous = snap.state?.revision ?? 0;
      if (!initial && request.expectedRevision !== previous) return conflict();
      if (previous >= Number.MAX_SAFE_INTEGER) return conflict();
      await authorize(scope, auth, signal, initial || migrating);
      if (
        migrating &&
        (!request.proof ||
          !(await ports.verifyQuiescence(scope, snap.binding!, id, request.proof, signal)))
      )
        return unavailable();
      const next = snap.state
        ? structuredClone(snap.state)
        : { revision: 0, switches: {}, defaults, mapping, roles: [] };
      next.revision = previous + 1;
      const changes: Change[] = [];
      const selected = await plan(next, changes, id);
      if (!validState(next) || changes.length > 100) return invalid();
      operation = {
        id,
        digest: fingerprint,
        binding,
        actorHash,
        ...(migrating ? { previousBinding: snap.binding! } : {}),
        action: auth.action,
        baseRevision: previous,
        next,
        changes,
        ...(selected ? { roleId: selected } : {}),
      };
      await audit(scope, { ...auth, phase: "allowed", operationId: id }, signal);
      checkCancellation(signal);
      await store.begin(scope, snap.workspaceRevision, operation, signal);
    } catch (error) {
      if (error instanceof HeimdallError && ["conflict", "unavailable"].includes(error.code)) {
        const won = await replay();
        if (won) return won;
      }
      if (error instanceof HeimdallError && ["forbidden", "conflict"].includes(error.code))
        await audit(scope, { ...auth, phase: "denied", operationId: id }, signal);
      throw error;
    }
    try {
      const writes = operation.changes.filter((change) => change.before !== change.present);
      if (operation.previousBinding) {
        const deletes = writes.filter((change) => !change.present);
        if (deletes.length) await ports.apply(scope, operation.previousBinding, deletes, signal);
        const adds = writes.filter((change) => change.present);
        if (adds.length) await ports.apply(scope, binding, adds, signal);
      } else if (writes.length) await ports.apply(scope, binding, writes, signal);
      if (
        operation.changes.length &&
        !(await ports.matches(scope, binding, operation.changes, signal))
      )
        throw new HeimdallError("outcome_unknown", id);
      await audit(scope, { ...auth, phase: "confirmed", operationId: id }, signal);
      return await store.finish(scope, operation, "confirmed", signal);
    } catch {
      throw new HeimdallError("outcome_unknown", id);
    }
  }

  function select(state: State, id: string) {
    const role = state.roles.find((role) => role.id === id);
    if (!role) throw new HeimdallError("not_found");
    return role;
  }
  function nameUnclaimed(state: State, label: string, id?: string) {
    if (state.roles.some((r) => r.name === label && r.id !== id)) conflict();
  }
  function customEdge(
    scope: Scope,
    id: string,
    permission: string,
    before: boolean,
    present: boolean,
  ): Change {
    return {
      tuple: {
        user: customRole(scope, id) + "#member",
        relation: mapping.customPermissions[permission]!,
        object: workspace(scope),
      },
      before,
      present,
    };
  }
  function adjustEdge(
    scope: Scope,
    adjustment: { assignment: string; relation: string },
    before: boolean,
    present: boolean,
  ): Change {
    const object = workspace(scope);
    return {
      tuple: { user: object + "#" + adjustment.assignment, relation: adjustment.relation, object },
      before,
      present,
    };
  }
  async function initialize(
    scope: Scope,
    actor: string,
    request: Initialization,
    signal: AbortSignal,
  ) {
    return execute(
      scope,
      { action: "initialize", actor },
      request,
      [],
      signal,
      async (_state, changes) => {
        for (const pairs of Object.values(adjustments))
          for (const adjustment of Object.values(pairs))
            changes.push(adjustEdge(scope, adjustment, false, adjustment.default));
        return undefined;
      },
    );
  }
  async function set(scope: Scope, actor: string, request: Adjustment, signal: AbortSignal) {
    const { role, permission, enabled } = request;
    const pairs = Object.hasOwn(adjustments, role) ? adjustments[role] : undefined;
    const adjustment = pairs && Object.hasOwn(pairs, permission) ? pairs[permission] : undefined;
    if (!adjustment || typeof enabled !== "boolean") return invalid();
    return execute(
      scope,
      { action: "set", actor, role, permissions: [permission] },
      request,
      [role, permission, enabled],
      signal,
      async (state, changes) => {
        const before = switchValue(state, role, permission) ?? adjustment.default;
        if (enabled && !before) {
          await grant(scope, actor, [permission], signal);
          if (await ports.hasRole(scope, actor, role, signal)) forbidden();
        }
        state.switches[role] = { ...own(state.switches, role), [permission]: enabled };
        changes.push(adjustEdge(scope, adjustment, before, enabled));
        return undefined;
      },
    );
  }
  async function create(scope: Scope, actor: string, request: CustomRole, signal: AbortSignal) {
    if (!allowed.length) return invalid();
    const label = name(request.name);
    const permissions = policyPermissions(request.permissions);
    return execute(
      scope,
      { action: "create", actor, permissions },
      request,
      [digest(label), permissions],
      signal,
      async (state, changes, id) => {
        if (state.roles.length >= maxCustomRoles) return conflict();
        nameUnclaimed(state, label);
        await grant(scope, actor, permissions, signal);
        const selected = "role_" + id.slice(0, 32);
        state.roles.push({ id: selected, name: label, permissions, assignments: {} });
        for (const permission of permissions)
          changes.push(customEdge(scope, selected, permission, false, true));
        return selected;
      },
    );
  }
  async function update(scope: Scope, actor: string, request: RoleUpdate, signal: AbortSignal) {
    const id = request.roleId;
    if (
      !allowed.length ||
      !roleId(id) ||
      (request.name === undefined && request.permissions === undefined)
    )
      return invalid();
    const label = request.name === undefined ? null : name(request.name);
    const nextPermissions =
      request.permissions === undefined ? null : policyPermissions(request.permissions);
    return execute(
      scope,
      {
        action: "update",
        actor,
        role: id,
        ...(nextPermissions ? { permissions: nextPermissions } : {}),
      },
      request,
      [id, label === null ? null : digest(label), nextPermissions],
      signal,
      async (state, changes) => {
        const selected = select(state, id);
        if (label !== null) {
          nameUnclaimed(state, label, id);
          selected.name = label;
        }
        if (nextPermissions !== null) {
          const added = nextPermissions.filter((p) => !selected.permissions.includes(p));
          if (added.length) {
            await grant(scope, actor, added, signal);
            const current = await generation(scope, actor, signal);
            if (!current) return forbidden();
            const tuple = assignmentTuple(scope, id, digest(actor), current);
            if (
              await ports.matches(scope, binding, [{ tuple, before: true, present: true }], signal)
            )
              forbidden();
          }
          for (const permission of new Set([...selected.permissions, ...nextPermissions]))
            changes.push(
              customEdge(
                scope,
                id,
                permission,
                selected.permissions.includes(permission),
                nextPermissions.includes(permission),
              ),
            );
          selected.permissions = nextPermissions;
        }
        return id;
      },
    );
  }
  async function retire(scope: Scope, actor: string, request: Retirement, signal: AbortSignal) {
    const id = request.roleId;
    if (!allowed.length || !roleId(id)) return invalid();
    return execute(
      scope,
      { action: "retire", actor, role: id },
      request,
      [id],
      signal,
      async (state, changes) => {
        const selected = select(state, id);
        if (Object.keys(selected.assignments).length) return conflict();
        for (const permission of selected.permissions)
          changes.push(customEdge(scope, id, permission, true, false));
        state.roles = state.roles.filter((role) => role.id !== id);
        return id;
      },
    );
  }
  async function assignChange(
    scope: Scope,
    actor: string,
    request: Assignment,
    signal: AbortSignal,
    action: "assign" | "unassign",
  ) {
    const { roleId: id, target } = request;
    if (!allowed.length || !roleId(id)) return invalid();
    try {
      decodeIdentity(target);
    } catch {
      return invalid();
    }
    return execute(
      scope,
      { action, actor, role: id, target },
      request,
      [id, digest(target)],
      signal,
      async (state, changes) => {
        const selected = select(state, id);
        let eligible = false;
        for (const role of mapping.assignmentRoles) {
          if (await ports.hasRole(scope, actor, role, signal)) {
            eligible = true;
            break;
          }
        }
        if (!eligible) return forbidden();
        const identity = digest(target);
        const before = selected.assignments[identity];
        if (action === "unassign") {
          if (before) {
            changes.push({
              tuple: assignmentTuple(scope, id, identity, before),
              before: true,
              present: false,
            });
            delete selected.assignments[identity];
          }
          return id;
        }
        if (actor === target) return forbidden();
        await grant(scope, actor, selected.permissions, signal);
        const current = await generation(scope, target, signal);
        if (!current) throw new HeimdallError("not_found");
        if (!before && Object.keys(selected.assignments).length >= maxAssignments)
          return conflict();
        if (before && before !== current)
          changes.push({
            tuple: assignmentTuple(scope, id, identity, before),
            before: true,
            present: false,
          });
        changes.push({
          tuple: assignmentTuple(scope, id, identity, current),
          before: before === current,
          present: true,
        });
        selected.assignments[identity] = current;
        return id;
      },
    );
  }

  async function recover(
    scope: Scope,
    actor: string,
    id: string,
    proof: string,
    signal: AbortSignal,
  ) {
    check(scope, actor, signal);
    if (!hexDigest(id) || !token(proof, 128)) return invalid();
    const auth = { action: "recover", actor } as const;
    await authorize(scope, auth, signal, true);
    const entry = await store.find(scope, id, signal);
    if (!entry) throw new HeimdallError("not_found");
    if (entry.receipt) return entry.receipt;
    const operation = entry.operation;
    if (
      !sameBinding(operation.binding, binding) ||
      !(await ports.verifyQuiescence(scope, operation.binding, id, proof, signal))
    )
      return unavailable();
    if (
      operation.previousBinding &&
      !(await ports.verifyQuiescence(scope, operation.previousBinding, id, proof, signal))
    )
      return unavailable();
    const matched = await ports.matches(scope, operation.binding, operation.changes, signal);
    const original = operation.changes.map((change) => ({ ...change, present: change.before }));
    if (
      !matched &&
      !(await ports.matches(
        scope,
        operation.previousBinding ?? operation.binding,
        original,
        signal,
      ))
    )
      return unavailable();
    const status = matched ? "confirmed" : "failed";
    await audit(scope, { ...auth, phase: status, operationId: id, recovery: true }, signal);
    return store.finish(scope, operation, status, signal);
  }

  function activeEdges(scope: Scope, state: State): Map<string, Tuple> {
    const edges = new Map<string, Tuple>();
    const add = (tuple: Tuple) =>
      edges.set([tuple.object, tuple.relation, tuple.user].join("|"), tuple);
    for (const [role, pairs] of Object.entries(state.mapping.adjustments)) {
      for (const [permission, adjustment] of Object.entries(pairs)) {
        if (switchValue(state, role, permission) ?? adjustment.default)
          add(adjustEdge(scope, adjustment, true, true).tuple);
      }
    }
    for (const role of state.roles) {
      for (const permission of role.permissions) {
        const relation = own(state.mapping.customPermissions, permission);
        if (!relation) unavailable();
        add({
          object: workspace(scope),
          relation: relation!,
          user: customRole(scope, role.id) + "#member",
        });
      }
    }
    return edges;
  }

  async function migrate(scope: Scope, actor: string, request: Migration, signal: AbortSignal) {
    if (!token(request.proof, 128)) return invalid();
    return execute(
      scope,
      { action: "migrate", actor },
      request,
      [binding.storeId, binding.modelId, binding.modelHash, binding.manifestVersion],
      signal,
      async (state, changes) => {
        if (
          state.roles.some(
            (role) =>
              !allowed.length ||
              role.permissions.some((permission) => !allowed.includes(permission)),
          )
        )
          return conflict();
        const previous = activeEdges(scope, state);
        const retained: State["switches"] = {};
        for (const [role, pairs] of Object.entries(state.switches)) {
          for (const [permission, enabled] of Object.entries(pairs)) {
            if (!own(own(adjustments, role), permission)) continue;
            retained[role] = { ...own(retained, role), [permission]: enabled };
          }
        }
        state.switches = retained;
        state.defaults = defaults;
        state.mapping = mapping;
        const desired = activeEdges(scope, state);
        for (const key of [...new Set([...previous.keys(), ...desired.keys()])].sort()) {
          const before = previous.has(key);
          const present = desired.has(key);
          if (before !== present)
            changes.push({ tuple: (desired.get(key) ?? previous.get(key))!, before, present });
        }
        return undefined;
      },
    );
  }

  async function preview(
    scope: Scope,
    actor: string,
    signal: AbortSignal,
  ): Promise<MigrationPreview> {
    check(scope, actor, signal);
    const auth = { action: "preview", actor } as const;
    await authorize(scope, auth, signal, true);
    const snapshot = await store.loadMaintenance(scope, signal);
    if (snapshot.blocked || !snapshot.binding || !snapshot.state) return unavailable();
    const { state } = snapshot;
    const affectedRoles = state.roles.flatMap((role) => {
      const removedPermissions = role.permissions.filter(
        (permission) => !allowed.includes(permission),
      );
      return !allowed.length || removedPermissions.length
        ? [
            {
              roleId: role.id,
              assignments: Object.keys(role.assignments).length,
              removedPermissions,
            },
          ]
        : [];
    });
    const removedAdjustments = Object.entries(state.defaults).flatMap(([role, pairs]) =>
      Object.keys(pairs)
        .filter((p) => !Object.hasOwn(defaults[role] ?? {}, p))
        .map((permission) => ({ role, permission })),
    );
    const changedDefaults = Object.entries(defaults).flatMap(([role, pairs]) =>
      Object.entries(pairs)
        .filter(
          ([p, enabled]) =>
            switchValue(state, role, p) === undefined &&
            own(own(state.defaults, role), p) !== enabled,
        )
        .map(([permission, enabled]) => ({ role, permission, enabled })),
    );
    await audit(scope, { ...auth, phase: "allowed" }, signal);
    return {
      previous: snapshot.binding,
      candidate: binding,
      revision: state.revision,
      affectedRoles,
      removedAdjustments,
      changedDefaults,
    };
  }
  return {
    read,
    initialize,
    set,
    create,
    update,
    retire,
    assign: (scope: Scope, actor: string, request: Assignment, signal: AbortSignal) =>
      assignChange(scope, actor, request, signal, "assign"),
    unassign: (scope: Scope, actor: string, request: Assignment, signal: AbortSignal) =>
      assignChange(scope, actor, request, signal, "unassign"),
    recover,
    preview,
    migrate,
  };
}
