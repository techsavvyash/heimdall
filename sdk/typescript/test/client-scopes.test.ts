import { readFileSync } from "node:fs";
import { describe, it, expect } from "vitest";
import { ClientRegistry, type ClientPolicy } from "../src/internal/execution/client-policy.js";
import { grantedScopes } from "../src/internal/scopes.js";

const fixture = JSON.parse(
  readFileSync(new URL("../../../contracts/fixtures/client-scopes.json", import.meta.url), "utf8"),
) as {
  cases: { name: string; scope?: string; granted: string[]; allowed: boolean }[];
  malformed: unknown[];
  rejectedRules: string[];
};
function registry(requiredScope: string, extra: Partial<ClientPolicy> = {}) {
  return new ClientRegistry(
    [
      {
        clientId: "reader",
        principals: ["human"],
        modes: ["independent"],
        permissions: [{ permission: "read", requiredScope }],
        ...extra,
      },
    ],
    (p) => p === "read",
  );
}
describe("verified client scope ceilings", () => {
  it.each(fixture.cases)("$name", ({ scope, granted, allowed }) => {
    const scopes = grantedScopes(scope);
    expect(scopes).toEqual(granted);
    expect(Object.isFrozen(scopes)).toBe(true);
    const clients = registry("report.read");
    expect(Boolean(clients.rule("reader", "read", undefined, scopes))).toBe(allowed);
    expect(clients.rule("reader", "read")).toBeUndefined();
    expect(clients.rule("reader", "write", undefined, scopes)).toBeUndefined();
    expect(clients.control("reader", "membership.assign_roles")).toBe(false);
  });
  it("refuses non-text or malformed evidence", () => {
    for (const bad of fixture.malformed) expect(() => grantedScopes(bad)).toThrow("unavailable");
  });
  it("refuses reserved, ambiguous or task-specific scopes", () => {
    for (const bad of fixture.rejectedRules)
      expect(() => registry(bad)).toThrow("invalid_argument");
    for (const extra of [
      { allGranted: true },
      { principals: ["agent"] },
      { modes: ["delegated"] },
    ] as Partial<ClientPolicy>[])
      expect(() => registry("report.read", extra)).toThrow("invalid_argument");
  });
});
