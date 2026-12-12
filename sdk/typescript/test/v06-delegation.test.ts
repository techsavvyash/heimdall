import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { Pool } from "pg";
import { expect, it } from "vitest";
import { Engine } from "../src/internal/delegation/engine.js";
import { PostgresStore } from "../src/internal/delegation/postgres.js";
import { decodeState } from "../src/internal/delegation/state.js";
import type {
  ActorRef,
  Caller,
  CreateGrant,
  ExecutionContext,
  ExecutionEvidence,
  InstructionRecord,
  GrantRecord,
  ExecutionRecord,
  Limits,
  LiveAuthority,
  Mode,
  OperationReceipt,
  Scope,
  Snapshot,
  StateRecord,
  Store,
  Target,
  WriteSnapshot,
} from "../src/internal/delegation/types.js";
import { HeimdallError, checkCancellation } from "../src/internal/errors.js";

type Step = {
  op: string;
  id?: string;
  key?: string;
  actor?: string;
  recipient?: string;
  initiator?: string;
  subject?: string;
  parentTask?: string;
  reference?: string;
  client?: string;
  audience?: string;
  workspace?: string;
  mode?: Mode;
  target?: string;
  targets?: string[];
  proofFrom?: string;
  expiresAt?: number;
  generation?: number;
  redelegate?: boolean;
  revision?: number;
  now?: number;
  purpose?: string;
  allowed?: boolean;
  available?: boolean;
  expected?: string;
  proof?: string;
  wantActor?: string;
  wantAuthority?: string;
  wantInitiator?: string;
  wantDeadline?: number;
  wantLineage?: string[];
  wantRevision?: number;
};

type Case = { name: string; limits: Limits; steps: Step[] };
const fixture = JSON.parse(
  readFileSync(new URL("../../../contracts/fixtures/delegation.json", import.meta.url), "utf8"),
) as {
  now: number;
  actors: Record<string, ActorRef>;
  targets: Record<string, Target>;
  invalidLimits: Limits[];
  limitProofs: Record<string, number[]>;
  malformedState: Pick<StateRecord, "id" | "kind">[];
  cases: Case[];
};
const signal = new AbortController().signal;

class MemorySnapshot implements WriteSnapshot {
  constructor(readonly rows: Map<string, StateRecord>) {}

  get(kind: "grant", id: string): Promise<GrantRecord | undefined>;
  get(kind: "instruction", id: string): Promise<InstructionRecord | undefined>;
  get(kind: "execution", id: string): Promise<ExecutionRecord | undefined>;
  async get(kind: StateRecord["kind"], id: string): Promise<StateRecord | undefined> {
    return this.rows.get(kind + ":" + id);
  }

  async put(record: StateRecord, previousRevision: number): Promise<void> {
    const key = record.kind + ":" + record.id;
    if ((this.rows.get(key)?.revision ?? 0) !== previousRevision)
      throw new HeimdallError("conflict");
    this.rows.set(key, record);
  }
}

class MemoryStore implements Store {
  readonly #rows = new Map<string, Map<string, StateRecord>>();
  readonly #receipts = new Map<string, { digest: string; receipt: OperationReceipt }>();

  async read<T>(
    scope: Scope,
    abort: AbortSignal,
    action: (snapshot: Snapshot) => Promise<T>,
  ): Promise<T> {
    checkCancellation(abort);
    return action(new MemorySnapshot(this.#rows.get(JSON.stringify(scope)) ?? new Map()));
  }

  async write(
    scope: Scope,
    operationId: string,
    digest: string,
    abort: AbortSignal,
    action: (snapshot: WriteSnapshot) => Promise<OperationReceipt>,
  ): Promise<OperationReceipt> {
    checkCancellation(abort);
    const scopeKey = JSON.stringify(scope);
    const operationKey = JSON.stringify([scopeKey, operationId]);
    const prior = this.#receipts.get(operationKey);
    if (prior !== undefined) {
      if (prior.digest !== digest) throw new HeimdallError("conflict");
      return prior.receipt;
    }
    const next = new Map(this.#rows.get(scopeKey));
    const outcome = await action(new MemorySnapshot(next));
    this.#rows.set(scopeKey, next);
    this.#receipts.set(operationKey, { digest, receipt: outcome });
    return outcome;
  }
}

const actor = (key: string) => fixture.actors[key]!;
const target = (key: string) => fixture.targets[key]!;

const bindingDigest = (id: string) => createHash("sha256").update(id).digest("hex");
const fixtureReport = process.env.HEIMDALL_AUTHORITY_FIXTURE_REPORT;
const fixtureScope = { productId: "phase3", environment: "test" };
function reportProof(data: object) {
  if (fixtureReport)
    appendFileSync(fixtureReport, JSON.stringify({ pid: process.pid, ...data }) + "\n", {
      mode: 0o600,
    });
}

async function runCase(
  testCase: Case,
  store: Store,
  workspaceId: string,
  readEligibility?: () => Promise<void>,
  report = false,
): Promise<number> {
  const rules: Step[] = [];
  const generations = new Map<string, number>();
  const executions = new Map<string, ExecutionEvidence>();
  const issuingExecutions = new Map<string, boolean>();
  let available = true;
  let now = fixture.now;
  const live: LiveAuthority = {
    async eligibility(_scope, ref) {
      if (!available) throw new HeimdallError("unavailable");
      await readEligibility?.();
      return generations.get(ref.subject) ?? 1;
    },
    async check(_scope, check) {
      if (!available) throw new HeimdallError("unavailable");
      return (
        rules.findLast(
          (rule) =>
            rule.purpose === check.purpose &&
            (rule.subject === undefined || rule.subject === check.subject.subject) &&
            (rule.actor === undefined || rule.actor === check.actor.subject) &&
            (rule.recipient === undefined || rule.recipient === check.recipient?.subject) &&
            (rule.initiator === undefined || rule.initiator === check.initiator?.subject) &&
            (rule.client === undefined || rule.client === check.clientId),
        )?.allowed ?? true
      );
    },
  };
  const issuingAgent = async (source: ExecutionEvidence) => {
    await readEligibility?.();
    return issuingExecutions.get(source.executionId) ?? true;
  };
  const createEngine = (hasVerifier: boolean) =>
    new Engine(store, live, {
      delegation: testCase.limits,
      now: () => now,
      ...(hasVerifier ? { issuingAgent } : {}),
    });
  let engine = createEngine(true);

  async function dispatch(step: Step, scope: Scope, operationId: string) {
    const execution = step.parentTask === undefined ? undefined : executions.get(step.parentTask)!;
    const caller: Caller = {
      actor: actor(step.actor ?? ""),
      clientId: execution?.clientId ?? step.client ?? "operator",
      audience: "product",
      ...(execution === undefined ? {} : { execution }),
    };
    const targets = step.targets?.map(target) ?? [];
    const expiresAt = step.expiresAt ?? 0;
    const id = step.id ?? "";
    const allowRedelegation = step.redelegate ?? false;
    switch (step.op) {
      case "time":
        now = step.now!;
        return;
      case "generation":
        generations.set(step.actor!, step.generation!);
        return;
      case "rule":
        rules.push(step);
        return;
      case "issuingAgent":
        issuingExecutions.set(id, step.allowed!);
        return;
      case "issuingAgentVerifier":
        engine = createEngine(step.available!);
        return;
      case "dependency":
        available = step.available!;
        return;
      case "grant": {
        const command: CreateGrant = {
          grantId: id,
          operationId,
          caller,
          recipient: actor(step.recipient!),
          targets,
          expiresAt,
          allowRedelegation,
        };
        return engine.createGrant(scope, command, signal);
      }
      case "revoke":
        return engine.revokeGrant(
          scope,
          {
            grantId: id,
            operationId,
            caller,
            expectedRevision: step.revision!,
          },
          signal,
        );
      case "restrict":
        return engine.restrictGrant(
          scope,
          {
            grantId: id,
            operationId,
            caller,
            expectedRevision: step.revision!,
            targets,
            expiresAt,
            allowRedelegation,
          },
          signal,
        );
      case "instruct":
        return engine.authorizeInstruction(
          scope,
          {
            instructionId: id,
            operationId,
            caller,
            executor: actor(step.recipient!),
            target: target(step.target!),
            expiresAt,
          },
          signal,
        );
      case "bind": {
        const evidence: ExecutionEvidence = {
          executor: actor(step.actor!),
          executionId: id,
          clientId: step.client ?? "executor",
          audience: step.audience ?? "product",
          mode: step.mode!,
          ...(step.reference === undefined ? {} : { authorityId: step.reference }),
          proofDigest: bindingDigest(id),
        };
        executions.set(id, evidence);
        return engine.bindExecution(scope, { operationId, evidence, targets, expiresAt }, signal);
      }
      case "check":
      case "verify": {
        const prior = executions.get(id)!;
        const { authorityId, ...common } = prior;
        const mode = step.mode ?? prior.mode;
        const evidence: ExecutionEvidence = {
          ...common,
          mode,
          clientId: step.client ?? prior.clientId,
          audience: step.audience ?? prior.audience,
          ...(mode === "independent" ? {} : { authorityId: step.reference ?? authorityId! }),
          proofDigest: bindingDigest(step.proofFrom ?? id),
        };
        return step.op === "verify"
          ? engine.verifyExecution(scope, evidence, signal)
          : engine.checkExecution(scope, evidence, target(step.target!), signal);
      }
      default:
        throw new Error("unknown fixture step");
    }
  }

  let completed = 0;
  let deadline: number | undefined;
  for (const [index, step] of testCase.steps.entries()) {
    const workspace = workspaceId + (step.workspace === undefined ? "" : "-" + step.workspace);
    const scope = { ...fixtureScope, workspaceId: workspace };
    const operationId = step.key ?? "op-" + index;
    const detail = step.op + " " + (step.id ?? "") + " " + index;
    let result: ExecutionContext | OperationReceipt | undefined;
    let errorCode: string | undefined;
    try {
      result = await dispatch(step, scope, operationId);
    } catch (error) {
      if (!(error instanceof HeimdallError)) throw error;
      errorCode = error.code;
    }
    strictEqual(errorCode, step.expected, detail);
    if (step.wantRevision !== undefined)
      strictEqual((result as OperationReceipt).revision, step.wantRevision, detail);
    const view = result as ExecutionContext;
    if (step.wantActor !== undefined) deepStrictEqual(view.actor, actor(step.wantActor), detail);
    if (step.wantAuthority !== undefined)
      deepStrictEqual(view.authority, actor(step.wantAuthority), detail);
    if (step.wantInitiator !== undefined)
      deepStrictEqual(view.initiator, actor(step.wantInitiator), detail);
    if (step.wantDeadline !== undefined) strictEqual(view.expiresAt, step.wantDeadline, detail);
    if (step.wantLineage !== undefined)
      deepStrictEqual(
        view.grantLineage.map(({ id }) => id),
        step.wantLineage,
        detail,
      );
    if (step.proof === "before-deadline") {
      deadline = view.expiresAt;
      strictEqual(now, deadline - 1);
    } else if (step.proof === "at-deadline") {
      strictEqual(now, deadline);
      strictEqual(errorCode, "forbidden");
      if (report) reportProof({ boundary: "at-deadline", now });
    } else if (step.proof !== undefined) {
      strictEqual(errorCode, "forbidden");
      strictEqual(step.op, "grant");
      if (store instanceof MemoryStore)
        strictEqual(await store.read(scope, signal, (s) => s.get("grant", step.id!)), undefined);
      if (report) {
        const capped = step.proof === "deadline-exceeds-limit";
        reportProof({
          scenario: capped ? "A6" : "A1",
          name: step.proof,
          profile: capped ? "standard" : testCase.name.replace("-to-", "-"),
          outcome: errorCode,
          observations: ["no-grant"],
          operationId,
          workspace,
          ...fixtureScope,
        });
      }
    }
    completed++;
  }
  return completed;
}

it.each(fixture.cases)("$name", async (testCase) => {
  expect(await runCase(testCase, new MemoryStore(), "north", undefined, !!fixtureReport)).toBe(
    testCase.steps.length,
  );
});

it.each(fixture.malformedState)("refuses malformed durable authorization $id", (record) => {
  expect(() => decodeState(record, record.kind, record.id)).toThrow("unavailable");
});

it.each(fixture.invalidLimits)("rejects invalid limits %j", (limits) => {
  const live: LiveAuthority = { eligibility: async () => 1, check: async () => true };
  expect(() => new Engine(new MemoryStore(), live, { delegation: limits })).toThrow(
    "invalid_argument",
  );
});

it("starts with delegation disabled", async () => {
  const live: LiveAuthority = { eligibility: async () => 1, check: async () => true };
  const workspace = "north";
  const scope = { ...fixtureScope, workspaceId: workspace };
  const store = new MemoryStore();
  const options = { now: () => fixture.now };
  const disabled = new Engine(store, live, options);
  const enabled = new Engine(store, live, {
    ...options,
    delegation: { maxDepth: 1, maxLifetimeMs: 1000 },
  });
  for (const [name, indexes] of Object.entries(fixture.limitProofs)) {
    for (const index of indexes)
      expect(() => new Engine(store, live, { delegation: fixture.invalidLimits[index]! })).toThrow(
        "invalid_argument",
      );
    const operationId = "configure-" + name;
    const grant: CreateGrant = {
      grantId: name,
      operationId,
      recipient: actor("agentA"),
      targets: [target("readA")],
      caller: { actor: actor("humanA"), clientId: "operator", audience: "product" },
      expiresAt: fixture.now + 1000,
      allowRedelegation: false,
    };
    await expect(disabled.createGrant(scope, grant, signal)).rejects.toMatchObject({
      code: "forbidden",
    });
    strictEqual(await store.read(scope, signal, (s) => s.get("grant", name)), undefined);
    await expect(enabled.createGrant(scope, grant, signal)).resolves.toMatchObject({
      kind: "grant",
      id: name,
    });
    reportProof({
      scenario: "A6",
      name,
      profile: "standard",
      outcome: "invalid-config",
      observations: ["delegation-disabled"],
      operationId,
      workspace,
      ...fixtureScope,
    });
  }
});

it.skipIf(!process.env.HEIMDALL_TEST_DELEGATION_DB)(
  "replays the lifecycle while eligibility queries the same single-connection pool",
  async () => {
    const pool = new Pool({ connectionString: process.env.HEIMDALL_TEST_DELEGATION_DB, max: 1 });
    try {
      const counts = [];
      for (const [index, testCase] of fixture.cases.entries())
        counts.push(
          await runCase(
            testCase,
            new PostgresStore(pool),
            "ts-" + process.pid + "-" + index,
            async () => {
              await pool.query("SELECT 1");
            },
          ),
        );
      expect(counts).toEqual(fixture.cases.map(({ steps }) => steps.length));
    } finally {
      await pool.end();
    }
  },
  30_000,
);

it.skipIf(!process.env.HEIMDALL_TEST_DELEGATION_PAIR)(
  "shares records and operation receipts with the Go SDK",
  async () => {
    const pool = new Pool({ connectionString: process.env.HEIMDALL_TEST_DELEGATION_DB });
    try {
      const phase = process.env.HEIMDALL_TEST_DELEGATION_PAIR;
      const testCase = fixture.cases.find(({ name }) => name === "agent-to-agent")!;
      const steps =
        phase === "seed"
          ? testCase.steps
          : [
              ...testCase.steps.slice(0, -1),
              { op: "check", id: "task", target: "readA", expected: "forbidden" },
            ];
      const workspace = process.env.HEIMDALL_TEST_DELEGATION_PAIR_SCOPE ?? "sdk-pair";
      expect(await runCase({ ...testCase, steps }, new PostgresStore(pool), workspace)).toBe(
        steps.length,
      );
    } finally {
      await pool.end();
    }
  },
);

it.skipIf(!process.env.HEIMDALL_TEST_DELEGATION_DB)(
  "refuses an observed grant revision changed during a read",
  async () => {
    const pool = new Pool({ connectionString: process.env.HEIMDALL_TEST_DELEGATION_DB, max: 1 });
    const store = new PostgresStore(pool);
    const scope = {
      productId: "phase3",
      environment: "test",
      workspaceId: "ts-stale-" + process.pid,
    };
    const caller = { actor: actor("humanA"), clientId: "operator", audience: "product" };
    const engine = new Engine(
      store,
      { eligibility: async () => 1, check: async () => true },
      {
        delegation: { maxDepth: 1, maxLifetimeMs: 1000 },
        now: () => fixture.now,
      },
    );
    try {
      await engine.createGrant(
        scope,
        {
          operationId: "create",
          grantId: "grant",
          caller,
          recipient: actor("agentA"),
          targets: [target("readA")],
          expiresAt: fixture.now + 1000,
          allowRedelegation: false,
        },
        signal,
      );
      let checks = 0;
      await expect(
        store.read(scope, signal, async (snapshot) => {
          const grant = await snapshot.get("grant", "grant");
          checks++;
          await engine.revokeGrant(
            scope,
            {
              operationId: "revoke",
              grantId: "grant",
              caller,
              expectedRevision: 1,
            },
            signal,
          );
          return grant;
        }),
      ).rejects.toMatchObject({ code: "unavailable" });
      expect(checks).toBe(1);
    } finally {
      await pool.end();
    }
  },
);

it.skipIf(!process.env.HEIMDALL_TEST_DELEGATION_DB)(
  "keeps an expired staged mutation out of storage",
  async () => {
    const pool = new Pool({ connectionString: process.env.HEIMDALL_TEST_DELEGATION_DB, max: 1 });
    const expiresAt = fixture.now + 1000;
    let remaining = 2;
    let expireAtCommit = true;
    const engine = new Engine(
      new PostgresStore(pool),
      { eligibility: async () => 1, check: async () => true },
      {
        delegation: { maxDepth: 1, maxLifetimeMs: 1000 },
        now: () => (expireAtCommit && remaining-- === 0 ? expiresAt : fixture.now),
      },
    );
    const scope = {
      productId: "phase3",
      environment: "test",
      workspaceId: "ts-expiry-" + process.pid,
    };
    const command: CreateGrant = {
      operationId: "create",
      grantId: "grant",
      caller: { actor: actor("humanA"), clientId: "operator", audience: "product" },
      recipient: actor("agentA"),
      targets: [target("readA")],
      expiresAt,
      allowRedelegation: false,
    };
    try {
      await expect(engine.createGrant(scope, command, signal)).rejects.toMatchObject({
        code: "forbidden",
      });
      expireAtCommit = false;
      await expect(engine.createGrant(scope, command, signal)).resolves.toEqual({
        kind: "grant",
        id: "grant",
        revision: 1,
      });
    } finally {
      await pool.end();
    }
  },
);
