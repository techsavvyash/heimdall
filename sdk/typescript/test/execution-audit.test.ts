import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, it, expect } from "vitest";
import { validateAuditEvent } from "../src/internal/audit.js";
import { validateAuditShape } from "../src/internal/audit-shape.js";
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
