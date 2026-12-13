import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import type { Principal } from "../src/runtime.js";
import { HeimdallError } from "../src/internal/errors.js";
import { ClientRegistry } from "../src/internal/execution/client-policy.js";
import { verifySource, type ProofSources } from "../src/internal/execution/proof-source.js";
import type { Scope } from "../src/internal/execution/proof.js";
import type { HumanWorkload } from "../src/internal/execution/types.js";

type Vector = {
  name: string;
  handle: string;
  sender: string;
  expiresAt: number;
  digest?: string;
  error?: string;
};
const fixture = JSON.parse(
  readFileSync(
    new URL("../../../contracts/fixtures/human-execution-proof.json", import.meta.url),
    "utf8",
  ),
) as {
  scope: Scope;
  workload: Omit<HumanWorkload, "senderBinding" | "expiresAt">;
  cases: Vector[];
};
const [original, second, , changedDeadline] = fixture.cases as [Vector, Vector, Vector, Vector];
const registry = new ClientRegistry(
  [{ clientId: "web", principals: ["human"], modes: ["independent"], allGranted: true }],
  () => true,
);

function setup(vector: Vector) {
  const evidence = Object.freeze({ task: "host-opaque-evidence" });
  const workload = {
    ...fixture.workload,
    senderBinding: vector.sender,
    expiresAt: vector.expiresAt,
  };
  const verifiedHandles: string[] = [];
  const deploymentChecks: number[] = [];
  const session = { handle: vector.handle, clientId: fixture.workload.clientId };
  const credential = { kind: "human" as const, session, workloadEvidence: evidence };
  let refreshRevision = 1;
  let revoked = false;
  const ports: ProofSources = {
    scope: fixture.scope,
    registry,
    identity: {
      async authenticate(passed: typeof session) {
        if (revoked) throw new HeimdallError("unauthenticated");
        verifiedHandles.push(passed.handle);
        return {
          ...fixture.workload.actor,
          clientId: session.clientId,
          identityValidatedAt: refreshRevision,
        } as Principal;
      },
    } as unknown as ProofSources["identity"],
    auth: {
      currentHuman: async (actor: Principal) => {
        deploymentChecks.push(actor.identityValidatedAt);
      },
    } as unknown as ProofSources["auth"],
    options: {
      clients: [],
      resolveTask: async () => ({ targets: [], expiresAt: 1 }),
      verifyHumanWorkload: async (supplied) => {
        assert.equal(supplied, evidence);
        return workload;
      },
    },
  };
  return {
    ports,
    workload,
    credential,
    verifiedHandles,
    deploymentChecks,
    refresh: () => refreshRevision++,
    revoke: () => {
      revoked = true;
    },
  };
}

test.each(fixture.cases)("human task binding for $name", async (vector) => {
  const { ports, credential } = setup(vector);
  const result = await verifySource(ports, credential, new AbortController().signal).then(
    ({ evidence }) => evidence.proofDigest,
    (error: unknown) => {
      assert.ok(error instanceof HeimdallError);
      return error.code;
    },
  );
  expect(result).toBe(vector.digest ?? vector.error);
});

test("session credential is captured before authentication and refresh keeps the task binding", async () => {
  const { ports, credential, verifiedHandles, deploymentChecks, refresh } = setup(original);
  const signal = new AbortController().signal;
  const verifying = verifySource(ports, credential, signal);
  credential.session.handle = second.handle;
  const proof = await verifying;
  refresh();
  await proof.current(signal, true);
  expect(verifiedHandles).toEqual([original.handle, original.handle]);
  expect(deploymentChecks).toEqual([1, 2]);
  expect(proof.evidence.proofDigest).toBe(original.digest);
});

test("live workload changes and revoked sessions fail closed", async () => {
  const { ports, credential, workload, revoke } = setup(original);
  const signal = new AbortController().signal;
  const proof = await verifySource(ports, credential, signal);
  workload.expiresAt = changedDeadline.expiresAt;
  await expect(proof.current(signal)).rejects.toThrow("unauthenticated");
  workload.expiresAt = original.expiresAt;
  revoke();
  await expect(proof.current(signal)).rejects.toThrow("unauthenticated");
});

test("workload callback failures remain typed and cancellation wins over late results", async () => {
  const { ports, credential, workload } = setup(original);
  const controller = new AbortController();
  const failed = {
    ...ports,
    options: {
      ...ports.options,
      verifyHumanWorkload: async () => {
        throw new Error("private host failure");
      },
    },
  };
  await expect(verifySource(failed, credential, controller.signal)).rejects.toThrow("unavailable");
  const cancelled = {
    ...ports,
    options: {
      ...ports.options,
      verifyHumanWorkload: async () => {
        controller.abort();
        return workload;
      },
    },
  };
  await expect(verifySource(cancelled, credential, controller.signal)).rejects.toThrow("cancelled");
});
