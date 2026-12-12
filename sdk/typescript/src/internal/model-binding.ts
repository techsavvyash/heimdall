import { createHash } from "node:crypto";
import { ProviderThrottled } from "./provider-backoff.js";
import { bounded } from "./audited-decision.js";
import { isDeepStrictEqual } from "node:util";
import { compileTenantModel } from "./tenant-model.js";
import { readObjectJSON } from "./object-json.js";
import { queryBatch } from "./permission-batch.js";
import { openFGAHTTP } from "./openfga-http.js";
import { validateOpenFGAEndpoint } from "./endpoints.js";
import { HeimdallError, checkCancellation } from "./errors.js";
type Compiled = ReturnType<typeof compileTenantModel>;
type Config = {
  url: string;
  storeId: string;
  modelId: string;
  profile: "production" | "loopback";
  privateHttpOrigin?: string;
};
type ObjectValue = Record<string, unknown>;
const object = (value: unknown): ObjectValue => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
  return value as ObjectValue;
};
function userset(value: unknown): unknown {
  const node = object(value);
  const result = { ...node };
  if ("computedUserset" in node)
    result.computedUserset = { object: "", ...object(node.computedUserset) };
  if ("tupleToUserset" in node) {
    const value = object(node.tupleToUserset);
    result.tupleToUserset = {
      ...value,
      tupleset: { object: "", ...object(value.tupleset) },
      computedUserset: { object: "", ...object(value.computedUserset) },
    };
  }
  for (const operation of ["union", "intersection"]) {
    if (operation in node) {
      const operationNode = object(node[operation]);
      if (!Array.isArray(operationNode.child)) throw new Error();
      result[operation] = { ...operationNode, child: operationNode.child.map(userset) };
    }
  }
  if ("difference" in node) {
    const difference = object(node.difference);
    result.difference = {
      ...difference,
      base: userset(difference.base),
      subtract: userset(difference.subtract),
    };
  }
  return result;
}
// Only the pinned API's explicit protobuf defaults are added; unknown fields survive comparison.
function wireModel(value: unknown): unknown {
  const model = object(value);
  if (!Array.isArray(model.type_definitions)) throw new Error();
  return {
    conditions: {},
    ...model,
    type_definitions: model.type_definitions.map((value) => {
      const type = object(value);
      const relations = Object.fromEntries(
        Object.entries(object(type.relations === undefined ? {} : type.relations)).map(
          ([name, value]) => [name, userset(value)],
        ),
      );
      let metadata: unknown = null;
      if (type.metadata !== undefined && type.metadata !== null) {
        const m = object(type.metadata);
        metadata = {
          module: "",
          source_info: null,
          ...m,
          relations: Object.fromEntries(
            Object.entries(object(m.relations)).map(([name, value]) => {
              const relation = object(value);
              if (!Array.isArray(relation.directly_related_user_types)) throw new Error();
              return [
                name,
                {
                  module: "",
                  source_info: null,
                  ...relation,
                  directly_related_user_types: relation.directly_related_user_types.map(
                    (value) => ({ condition: "", ...object(value) }),
                  ),
                },
              ];
            }),
          ),
        };
      }
      return { ...type, relations, metadata };
    }),
  };
}
function freeze<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}
// Internal boundary: manifest and binding must have passed structural schema validation.
type Tuple = Readonly<{ user: string; relation: string; object: string }>;
type MembershipContext = (
  user: string,
  workspace: string,
  signal: AbortSignal,
) => Promise<Tuple | undefined | null>;

export function exactTuple(page: Record<string, unknown>, tuple: Tuple): boolean {
  if (!Array.isArray(page.tuples) || page.tuples.length > 1 || page.continuation_token !== "")
    throw new HeimdallError("unavailable");
  if (!page.tuples.length) return false;
  const key = page.tuples[0]?.key as Record<string, unknown> | undefined;
  if (
    !key ||
    key.user !== tuple.user ||
    key.relation !== tuple.relation ||
    key.object !== tuple.object ||
    (key.condition !== undefined && key.condition !== null)
  )
    throw new HeimdallError("unavailable");
  return true;
}

export class PinnedModel {
  private membershipContext?: MembershipContext;
  bindMembership(fn: MembershipContext) {
    if (this.membershipContext || typeof fn !== "function" || !this.compiled.rolePolicy)
      throw new HeimdallError("invalid_argument");
    this.membershipContext = fn;
  }
  private async membership(user: string, workspace: string, signal: AbortSignal) {
    if (
      !this.compiled.rolePolicy ||
      !Object.keys(this.compiled.rolePolicy.customPermissions).length
    )
      return;
    if (!this.membershipContext) throw new HeimdallError("unavailable");
    const extra = await this.membershipContext(user, workspace, signal);
    if (
      extra &&
      (extra.user !== user ||
        extra.relation !== "identity" ||
        !extra.object.startsWith("role_membership:v1."))
    )
      throw new HeimdallError("unavailable");
    return extra ?? undefined;
  }
  async hasTuple(tuple: Tuple, signal: AbortSignal) {
    const page = await this.request(
      "/read",
      signal,
      { tuple_key: tuple, page_size: 2, consistency: "HIGHER_CONSISTENCY" },
      65536,
      true,
    );
    return exactTuple(page, tuple);
  }
  checkTuple(tuple: Tuple, signal: AbortSignal) {
    return this.checkObject(tuple.user, tuple.object, tuple.relation, signal);
  }
  async writeTuples(writes: readonly Tuple[], deletes: readonly Tuple[], signal: AbortSignal) {
    if ((!writes.length && !deletes.length) || writes.length + deletes.length > 100)
      throw new HeimdallError("invalid_argument");
    const reply = await this.request(
      "/write",
      signal,
      {
        authorization_model_id: this.config.modelId,
        ...(writes.length ? { writes: { tuple_keys: writes } } : {}),
        ...(deletes.length ? { deletes: { tuple_keys: deletes } } : {}),
      },
      65536,
      true,
    );
    if (Object.keys(reply).length) throw new HeimdallError("unavailable");
  }
  private readonly config: Config;
  private readonly compiled: Compiled;
  constructor(
    config: Config,
    manifest: Parameters<typeof compileTenantModel>[0],
    binding: Parameters<typeof compileTenantModel>[1],
    artifact: Compiled,
    private readonly credential: (signal: AbortSignal) => Promise<string>,
  ) {
    try {
      validateOpenFGAEndpoint(config.url, config.profile, config.privateHttpOrigin);
      if (
        ![config.storeId, config.modelId].every(
          (v) => typeof v === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(v),
        ) ||
        typeof credential !== "function"
      )
        throw new Error();
      const compiled = compileTenantModel(manifest, binding);
      if (
        !isDeepStrictEqual(compiled, artifact) ||
        Buffer.byteLength(JSON.stringify(compiled)) > 1048576
      )
        throw new Error();
      this.config = { ...config };
      this.compiled = freeze(compiled);
    } catch {
      throw new HeimdallError("invalid_argument");
    }
  }
  async verify(signal?: AbortSignal) {
    const bounded = AbortSignal.any([AbortSignal.timeout(5000), ...(signal ? [signal] : [])]);
    checkCancellation(bounded);
    try {
      const parsed = await this.request("/authorization-models/" + this.config.modelId, bounded);
      if (Object.keys(parsed).length !== 1) throw new Error();
      const model = object(parsed.authorization_model);
      if (model.id !== this.config.modelId) throw new Error();
      const { id: _id, ...contents } = model;
      if (!isDeepStrictEqual(wireModel(contents), wireModel(this.compiled.model)))
        throw new Error();
      checkCancellation(bounded);
      return freeze({
        storeId: this.config.storeId,
        modelId: this.config.modelId,
        ...this.compiled,
      });
    } catch (error) {
      checkCancellation(bounded);
      if (error instanceof ProviderThrottled) throw error;
      throw new HeimdallError("unavailable");
    }
  }
  async check(user: string, workspace: string, permission: string, signal: AbortSignal) {
    if (!Object.hasOwn(this.compiled.permissions, permission))
      throw new HeimdallError("invalid_argument");
    return this.checkObject(
      user,
      "workspace:" + workspace,
      this.compiled.permissions[permission]!,
      signal,
      undefined,
      workspace,
    );
  }
  async checkBatch(
    user: string,
    workspace: string,
    permissions: readonly string[],
    signal: AbortSignal,
  ) {
    return queryBatch(
      permissions,
      this.compiled.permissions,
      user,
      workspace,
      this.config.modelId,
      (body) => this.request("/batch-check", signal, body),
      signal,
      await this.membership(user, workspace, signal),
    );
  }
  checkMembership(user: string, workspace: string, signal: AbortSignal) {
    return this.checkRelation(user, workspace, "member", signal);
  }
  async checkRole(user: string, workspace: string, role: string, signal: AbortSignal) {
    if (!Object.hasOwn(this.compiled.roles, role)) throw new HeimdallError("invalid_argument");
    return this.checkRelation(user, workspace, this.compiled.roles[role]!.effective, signal);
  }
  checkDelegation(user: string, workspace: string, role: string, signal: AbortSignal) {
    if (!Object.hasOwn(this.compiled.roles, role)) throw new HeimdallError("invalid_argument");
    return this.checkRelation(user, workspace, this.compiled.roles[role]!.delegate, signal);
  }
  async directMembership(user: string, workspace: string, signal: AbortSignal) {
    const object = "workspace:" + workspace;
    const known = new Set([
      "member",
      ...Object.values(this.compiled.roles).map((role) => role.assignment),
    ]);
    const result = new Set<string>();
    let cursor = "";
    for (let index = 0; index < 2; index++) {
      const page = await this.request("/read", signal, {
        tuple_key: { object, user },
        consistency: "HIGHER_CONSISTENCY",
        page_size: 100,
        ...(cursor ? { continuation_token: cursor } : {}),
      });
      if (
        !Array.isArray(page.tuples) ||
        page.tuples.length > 100 ||
        (page.continuation_token !== undefined && typeof page.continuation_token !== "string")
      )
        throw new HeimdallError("unavailable");
      for (const row of page.tuples) {
        const key = row?.key;
        if (
          key?.object !== object ||
          key.user !== user ||
          !known.has(key.relation) ||
          result.has(key.relation) ||
          (key.condition !== undefined && key.condition !== null)
        )
          throw new HeimdallError("unavailable");
        result.add(key.relation);
      }
      if (!page.continuation_token) return result;
      if (page.tuples.length === 0 || page.continuation_token === cursor)
        throw new HeimdallError("unavailable");
      cursor = page.continuation_token;
    }
    throw new HeimdallError("unavailable");
  }
  readDirectMembers(workspace: string, cursor: string | null, signal: AbortSignal) {
    return this.readDirectPrincipals(workspace, "member", cursor, signal);
  }
  directoryCandidates(
    workspace: string,
    ownerRole: string,
    phase: "owners" | "members",
    cursor: string | null,
    limit: number,
    signal: AbortSignal,
  ) {
    const relation = phase === "owners" ? this.compiled.roles[ownerRole]!.assignment : "member";
    return this.readDirectPrincipals(workspace, relation, cursor, signal, limit);
  }
  async directoryMembership(
    user: string,
    workspace: string,
    ownerRole: string,
    signal: AbortSignal,
  ) {
    const current = await this.directMembership(user, workspace, signal);
    const directRoles = Object.keys(this.compiled.roles)
      .filter((role) => current.has(this.compiled.roles[role]!.assignment))
      .sort();
    return { member: current.has("member"), owner: directRoles.includes(ownerRole), directRoles };
  }
  async readDirectPrincipals(
    workspace: string,
    relation: string,
    cursor: string | null,
    signal: AbortSignal,
    limit?: number,
  ) {
    const object = "workspace:" + workspace;
    const page = await this.request(
      "/read",
      signal,
      {
        tuple_key: { object, relation },
        consistency: "HIGHER_CONSISTENCY",
        page_size: limit ?? 20,
        ...(cursor ? { continuation_token: cursor } : {}),
      },
      1048576,
    );
    const next = page.continuation_token === undefined ? "" : page.continuation_token;
    if (
      !Array.isArray(page.tuples) ||
      page.tuples.length > (limit ?? 20) ||
      typeof next !== "string" ||
      !next.isWellFormed() ||
      Buffer.byteLength(next) > 8192 ||
      (next && (next === cursor || (limit === undefined && page.tuples.length === 0)))
    )
      throw new HeimdallError("unavailable");
    const users = new Set<string>();
    for (const row of page.tuples) {
      const key = row?.key;
      if (
        key?.object !== object ||
        key.relation !== relation ||
        typeof key.user !== "string" ||
        !key.user ||
        (key.condition !== null && key.condition !== undefined) ||
        users.has(key.user)
      )
        throw new HeimdallError("unavailable");
      users.add(key.user);
    }
    return { users: [...users], next: next || null };
  }
  async purgeWorkspace(workspace: string, operationId: string, signal: AbortSignal) {
    const object = "workspace:" + workspace;
    try {
      await this.verify(signal);
      // Each successful deletion changes the result set. Always read its first page.
      for (;;) {
        checkCancellation(signal);
        const page = await this.request(
          "/read",
          signal,
          {
            tuple_key: { object },
            consistency: "HIGHER_CONSISTENCY",
            page_size: 20,
          },
          1048576,
        );
        const cursor = page.continuation_token === undefined ? "" : page.continuation_token;
        if (
          !Array.isArray(page.tuples) ||
          page.tuples.length > 20 ||
          typeof cursor !== "string" ||
          (cursor && !page.tuples.length)
        )
          throw new HeimdallError("unavailable");
        if (page.tuples.length === 0) return;
        const keys = new Set<string>();
        const deletes = page.tuples.map((row) => {
          const key = row?.key;
          if (
            !key ||
            key.object !== object ||
            typeof key.user !== "string" ||
            !key.user ||
            typeof key.relation !== "string" ||
            !key.relation
          )
            throw new HeimdallError("unavailable");
          const hash = JSON.stringify([key.user, key.relation]);
          if (keys.has(hash)) throw new HeimdallError("unavailable");
          keys.add(hash);
          return { user: key.user, relation: key.relation, object };
        });
        await this.request("/write", signal, {
          authorization_model_id: this.config.modelId,
          deletes: { tuple_keys: deletes },
        });
      }
    } catch {
      throw new HeimdallError("outcome_unknown", operationId);
    }
  }

  async writeDirectMembership(
    user: string,
    workspace: string,
    writes: string[],
    deletes: string[],
    signal: AbortSignal,
  ) {
    if (writes.length + deletes.length === 0) return;
    const tupleKeys = (relations: string[]) =>
      relations.map((relation) => ({ user, object: "workspace:" + workspace, relation }));
    await this.request("/write", signal, {
      authorization_model_id: this.config.modelId,
      ...(writes.length ? { writes: { tuple_keys: tupleKeys(writes) } } : {}),
      ...(deletes.length ? { deletes: { tuple_keys: tupleKeys(deletes) } } : {}),
    });
  }
  checkResource(
    user: string,
    workspace: string,
    kind: string,
    id: string,
    permission: string,
    signal: AbortSignal,
  ) {
    const resources = this.compiled.resources;
    const mapping = resources && Object.hasOwn(resources, kind) ? resources[kind] : undefined;
    if (!mapping || !Object.hasOwn(mapping.permissions, permission))
      throw new HeimdallError("invalid_argument");
    const object = `${mapping.type}:${createHash("sha256").update(`${workspace}:${id}`).digest("hex")}`;
    return this.checkObject(
      user,
      object,
      mapping.permissions[permission]!,
      signal,
      workspace,
      workspace,
    );
  }

  private checkRelation(user: string, workspace: string, relation: string, signal: AbortSignal) {
    return this.checkObject(user, "workspace:" + workspace, relation, signal);
  }

  private async checkObject(
    user: string,
    object: string,
    relation: string,
    signal: AbortSignal,
    parent?: string,
    workspace?: string,
  ) {
    const tuples: Tuple[] = parent
      ? [{ user: "workspace:" + parent, object, relation: "parent" }]
      : [];
    if (workspace) {
      const extra = await this.membership(user, workspace, signal);
      if (extra) tuples.push(extra);
    }
    const result = await this.request("/check", signal, {
      authorization_model_id: this.config.modelId,
      tuple_key: { user, object, relation },
      consistency: "HIGHER_CONSISTENCY",
      ...(tuples.length ? { contextual_tuples: { tuple_keys: tuples } } : {}),
    });
    if (typeof result.allowed !== "boolean") throw new HeimdallError("unavailable");
    return result.allowed;
  }

  private async request(
    path: string,
    signal: AbortSignal,
    body?: Record<string, unknown>,
    maxBytes = body ? 65536 : 1048576,
    strictCollection = false,
  ) {
    try {
      const key = await bounded(this.credential, signal);
      if (typeof key !== "string" || !/^[\x21-\x7e]{1,8192}$/.test(key)) throw new Error();
      const headers = new Headers({ authorization: `Bearer ${key}` });
      if (body) headers.set("content-type", "application/json");
      const response = await openFGAHTTP(
        `${this.config.url.replace(/\/$/, "")}/stores/${this.config.storeId}${path}`,
        {
          headers,
          signal,
          ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
        },
        this.config.privateHttpOrigin !== undefined,
      );
      if (response.status !== 200 || !response.body) {
        await response.body?.cancel();
        if (response.status === 429)
          throw new ProviderThrottled(response.headers.get("retry-after"));
        throw new Error();
      }
      const parts: Uint8Array[] = [];
      let size = 0;
      const reader = response.body.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.length;
          if (size > maxBytes) throw new Error();
          parts.push(value);
        }
      } finally {
        await reader.cancel();
      }
      checkCancellation(signal);
      const raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
        Buffer.concat(parts),
      );
      return object(
        strictCollection
          ? readObjectJSON(raw, true)
          : path === "/batch-check" || path === "/check"
            ? readObjectJSON(raw)
            : JSON.parse(raw),
      );
    } catch (error) {
      checkCancellation(signal);
      if (error instanceof ProviderThrottled) throw error;
      throw new HeimdallError("unavailable");
    }
  }
}
