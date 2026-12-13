import { readFileSync } from "node:fs";
import type { Pool } from "pg";
import { afterEach, expect, test, vi } from "vitest";
import { HeimdallError } from "../src/internal/errors.js";
import { provisionApplication } from "../src/provisioning/application.js";
import { provisionProject } from "../src/provisioning/project.js";
import { readZitadel } from "../src/provisioning/zitadel.js";

const cases: {
  name: string;
  created: boolean;
  reads: string[];
  expected: string;
  attempts: number;
}[] = JSON.parse(
  readFileSync(
    new URL("../../../contracts/fixtures/provisioning-visibility.json", import.meta.url),
    "utf8",
  ),
);

test.concurrent.each(cases)("$name", async ({ created, reads, expected, attempts }) => {
  const controller = new AbortController();
  let count = 0;
  const result = readZitadel(created, controller.signal, async () => {
    switch (reads[count++]) {
      case "found":
        return true;
      case "missing":
        return null;
      case "cancelled":
        controller.abort();
        return null;
      case "unavailable":
        throw new HeimdallError("unavailable");
      default:
        throw new Error("Unexpected read");
    }
  });
  const outcome = await result.then(
    (value) => (value === null ? "missing" : "found"),
    (error: unknown) => {
      if (error instanceof HeimdallError) return error.code;
      throw error;
    },
  );
  expect(outcome).toBe(expected);
  expect(count).toBe(attempts);
});

const confirm = vi.fn<() => Promise<void>>();
vi.mock("../src/provisioning/journal.js", () => ({
  setupJournal: () => ({
    claim: async (ordinal: number) => ({ state: "claimed", dispatchId: "id-" + ordinal }),
    confirm,
  }),
}));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

test("only reads are repeated while ZITADEL projects the new IDs", async () => {
  const calls: string[] = [];
  const objects = new Map();
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const operation = url.split("/").at(-1)!;
    const body = JSON.parse(String(init.body));
    const id = body.applicationId ?? body.projectId;
    calls.push(operation + ":" + id);
    if (operation === "CreateProject") {
      objects.set(id, { project: { ...body, state: "PROJECT_STATE_ACTIVE" } });
      return Response.json({ projectId: id });
    }
    if (operation === "CreateApplication") {
      objects.set(id, {
        application: {
          ...body,
          state: "APPLICATION_STATE_ACTIVE",
          oidcConfiguration: { ...body.oidcConfiguration, clientId: "web" },
        },
      });
      return Response.json({
        applicationId: id,
        oidcConfiguration: { clientId: "web", clientSecret: "test" },
      });
    }
    if (calls.length === 2 || calls.length === 5) return new Response(null, { status: 404 });
    return Response.json(objects.get(id));
  });
  const pool = {} as Pool;
  const options = {
    scope: { productId: "example", environment: "test", fingerprint: "a".repeat(64), stepCount: 3 },
    issuer: "https://issuer.example.invalid",
    token: "test",
    name: "web",
    organizationId: "org",
  };
  const signal = new AbortController().signal;
  const projectId = await provisionProject(pool, options, signal);
  const saveSecret = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  await expect(
    provisionApplication(
      pool,
      {
        ...options,
        projectId,
        ordinal: 2,
        redirectUris: ["https://example.invalid/callback"],
        saveSecret,
        hasSecret: async () => true,
      },
      signal,
    ),
  ).resolves.toEqual({ applicationId: "id-2", clientId: "web" });
  expect(calls).toEqual([
    "CreateProject:id-1",
    "GetProject:id-1",
    "GetProject:id-1",
    "CreateApplication:id-2",
    "GetApplication:id-2",
    "GetApplication:id-2",
  ]);
  expect(saveSecret).toHaveBeenCalledTimes(1);
  expect(confirm).toHaveBeenCalledTimes(2);
});
