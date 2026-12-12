import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, it, expect } from "vitest";
import { validateAuditEvent } from "../src/internal/audit.js";
import { validateAuditShape } from "../src/internal/audit-shape.js";
import { auditDigest } from "../src/internal/audit-receipts.js";
import { buildRetentionIdentities } from "../src/internal/retention-identities.js";
const read = (name: string): unknown =>
  JSON.parse(readFileSync(new URL("../../../contracts/" + name, import.meta.url), "utf8"));
const schema = new Ajv2020({ strict: true }).compile(read("audit-event.schema.json") as object);
type Audit = Parameters<typeof validateAuditEvent>[0];
const fixture = read("fixtures/execution-audit.json") as {
  event: Audit;
  cases: {
    name: string;
    actor: Audit["actor"];
    shape: boolean;
    valid: boolean;
    origin?: "sdk" | "product";
    action?: string;
    tenantId?: string;
    outcome?: string;
  }[];
};
function accepts(check: () => void) {
  try {
    check();
    return true;
  } catch (error) {
    if (error instanceof Error && error.message === "invalid_argument") return false;
    throw error;
  }
}
describe("trusted execution audit", () => {
  it.each(fixture.cases)("$name", ({ name: _name, origin = "sdk", valid, shape, ...input }) => {
    const event = { ...fixture.event, ...input };
    expect(schema(event)).toBe(shape);
    expect(accepts(() => validateAuditShape(event))).toBe(shape);
    expect(
      accepts(() => {
        validateAuditShape(event);
        validateAuditEvent(event, origin, () => true);
      }),
    ).toBe(valid);
  });
});

type AssignmentCase = {
  name: string;
  shape: boolean;
  valid: boolean;
  actor?: "human" | "agent";
  actorFields?: Record<string, unknown>;
  assignment?: Record<string, unknown>;
  event?: Record<string, unknown>;
  omitAssignment?: string[];
  omitEvent?: string[];
  origin?: "sdk" | "product";
};
const assignments = read("fixtures/assignment-audit.json") as {
  event: Record<string, unknown>;
  human: Audit["actor"];
  agent: Audit["actor"];
  cases: AssignmentCase[];
};

describe("verified assignment audit", () => {
  it.each(assignments.cases)("$name", (c) => {
    const actor = assignments[c.actor ?? "agent"];
    const assignment: Record<string, unknown> = { ...actor.assignment, ...c.assignment };
    for (const key of c.omitAssignment ?? []) delete assignment[key];
    const event: Record<string, unknown> = {
      ...assignments.event,
      ...c.event,
      actor: { ...actor, ...c.actorFields, assignment },
    };
    for (const key of c.omitEvent ?? []) delete event[key];
    expect(schema(event)).toBe(c.shape);
    expect(accepts(() => validateAuditShape(event))).toBe(c.shape);
    expect(
      accepts(() => {
        validateAuditShape(event);
        validateAuditEvent(event as Audit, c.origin ?? "sdk", () => true);
      }),
    ).toBe(c.valid);
  });

  it("retains a completed assignment and rejects changes between request and terminal", () => {
    const terminal = { ...assignments.event, actor: assignments.agent };
    const request = {
      ...terminal,
      eventType: "heimdall.authorization.requested",
      eventId: "request-event",
      outcome: "requested",
    };
    const scope = { productId: "ledger", environment: "production", tenantId: "north" };
    const source = (event: Record<string, unknown>) => ({
      event,
      digest: auditDigest(event),
      routing: [],
      deliveryRows: 0,
    });
    expect(
      buildRetentionIdentities(scope, "completed", [source(request), source(terminal)]),
    ).toHaveLength(2);
    const drift = {
      ...terminal,
      actor: {
        ...terminal.actor,
        assignment: {
          ...terminal.actor.assignment,
          workloadDigest: "e".repeat(64),
        },
      },
    };
    expect(() =>
      buildRetentionIdentities(scope, "completed", [source(request), source(drift)]),
    ).toThrow("audit_unavailable");
  });
});
