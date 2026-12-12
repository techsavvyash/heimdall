import { readFileSync } from "node:fs";
import { describe, it, expect } from "vitest";
import { ClientRegistry, type ClientPolicy } from "../src/internal/execution/client-policy.js";
import { bindProof, type Scope, type Assignment } from "../src/internal/execution/proof.js";
const fixture = JSON.parse(
  readFileSync(
    new URL("../../../contracts/fixtures/execution-clients.json", import.meta.url),
    "utf8",
  ),
) as {
  scope: Scope;
  clients: ClientPolicy[];
  bindings: { name: string; assignment: Assignment; digest: string }[];
  rejected: ClientPolicy[][];
};
const known = (permission: string, type?: string) =>
  type === undefined
    ? ["read", "can.delegate", "can.request"].includes(permission)
    : type === "file" && permission === "read";
const registry = new ClientRegistry(fixture.clients, known);
describe("execution proof", () => {
  it.each(fixture.bindings.filter(({ digest }) => digest))(
    "binds $name",
    ({ assignment, digest }) => {
      const result = bindProof(fixture.scope, registry, assignment, 500);
      expect(result.proofDigest).toBe(digest);
      expect(Object.isFrozen(result.executor)).toBe(true);
    },
  );
  it.each(fixture.bindings.filter(({ digest }) => !digest))("refuses $name", ({ assignment }) => {
    expect(() => bindProof(fixture.scope, registry, assignment, 500)).toThrow("unauthenticated");
  });
  it.each(fixture.rejected.map((clients) => ({ clients })))(
    "rejects invalid policy %#",
    ({ clients }) => {
      expect(() => new ClientRegistry(clients, known)).toThrow("invalid_argument");
    },
  );
  it("separates explicit resource, workspace and administration ceilings", () => {
    expect(registry.clientsFor("agent")).toEqual(["tool"]);
    expect(registry.rule("tool", "read", "file")?.delegateWith).toBe("can.delegate");
    expect(registry.rule("tool", "read")).toBeUndefined();
    expect(registry.control("tool", "membership.list")).toBe(false);
    expect(registry.control("web@product", "membership.list")).toBe(true);
    expect(registry.control("web@product", "membership.assign_roles")).toBe(false);
    expect(registry.rule("web@product", "read")?.delegateWith).toBeUndefined();
    expect(registry.rule("web@product", "unregistered")).toBeUndefined();
  });
  it("never infers role changes or recovery rights from a role listing or broad business grants", () => {
    const clients = new ClientRegistry(
      [
        {
          clientId: "reader",
          principals: ["human"],
          modes: ["independent"],
          allGranted: true,
          administration: ["roles.list", "role_policy.read", "resource.grant"],
        },
      ],
      known,
    );
    expect(clients.control("reader", "role_policy.read")).toBe(true);
    expect(clients.control("reader", "resource.grant")).toBe(true);
    for (const action of [
      "role_policy.set",
      "role_policy.migrate",
      "resource.revoke",
      "resource.recover",
    ])
      expect(clients.control("reader", action)).toBe(false);
  });
  it("does not retain mutable product configuration", () => {
    const rules = [{ permission: "read", delegateWith: "can.delegate" }];
    const clients = new ClientRegistry([{ ...fixture.clients[0]!, permissions: rules }], known);
    rules[0]!.delegateWith = "can.request";
    expect(clients.rule("tool", "read")?.delegateWith).toBe("can.delegate");
  });
});
