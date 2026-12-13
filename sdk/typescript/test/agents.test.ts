import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { readAssertion } from "../src/internal/agents/assertion.js";
import { AgentRuntime } from "../src/internal/agents/runtime.js";
import type { AgentRuntimeOptions } from "../src/internal/agents/types.js";
import { HeimdallError } from "../src/internal/errors.js";

type FixtureCase = {
  name: string;
  header?: Record<string, unknown>;
  claims?: Record<string, unknown>;
  duplicateClaim?: boolean;
  duplicateHeader?: boolean;
  outcome: "selected" | "unauthenticated";
};

const fixture = JSON.parse(
  readFileSync(
    new URL("../../../contracts/fixtures/v06-agent-assertions.json", import.meta.url),
    "utf8",
  ),
) as {
  issuer: string;
  now: number;
  assertionId: string;
  header: Record<string, unknown>;
  claims: Record<string, unknown>;
  cases: FixtureCase[];
};
const segment = (base: object, patch: object | undefined, duplicate?: string) => {
  let json = JSON.stringify({ ...base, ...patch });
  if (duplicate) json = json.slice(0, -1) + "," + duplicate + "}";
  return Buffer.from(json).toString("base64url");
};

describe("machine assertion selection", () => {
  it.each(fixture.cases)("$name", (test) => {
    const header = segment(
      fixture.header,
      test.header,
      test.duplicateHeader ? '"kid":"machine-key"' : undefined,
    );
    const claims = segment(
      fixture.claims,
      test.claims,
      test.duplicateClaim ? '"sub":"machine-subject"' : undefined,
    );
    // Signature verification is an issuer exchange, outside assertion selection.
    const select = () =>
      readAssertion(
        header + "." + claims + ".AA",
        fixture.issuer,
        fixture.assertionId,
        fixture.now,
      );
    const outcome = () => {
      try {
        const proof = select();
        return { subject: proof.subject, keyId: proof.keyId };
      } catch (error) {
        if (error instanceof HeimdallError) return error.code;
        throw error;
      }
    };
    const expected =
      test.outcome === "selected"
        ? { subject: fixture.claims.sub, keyId: fixture.header.kid }
        : test.outcome;
    expect(outcome()).toEqual(expected);
  });

  it("requires a trusted host workload verifier before setup", async () => {
    const options = {
      scope: { productId: "product", environment: "test", issuer: fixture.issuer },
    };
    await expect(
      AgentRuntime.create(options as AgentRuntimeOptions, new AbortController().signal),
    ).rejects.toMatchObject({ code: "invalid_argument" });
  });
});
