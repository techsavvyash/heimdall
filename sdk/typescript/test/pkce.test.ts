import { readFileSync } from "node:fs";
import * as Effect from "effect/Effect";
import { expect, test, vi } from "vitest";
import { createPKCE as createEffectPKCE } from "../src/effect.js";
import { createPKCE, HeimdallError, type PKCE } from "../src/index.js";
import { freshSecret, isVerifier, pkce } from "../src/internal/sign-in/transport.js";

vi.mock(import("../src/internal/sign-in/transport.js"), async (importOriginal) => {
  const transport = await importOriginal();
  return {
    ...transport,
    freshSecret: vi.fn<typeof transport.freshSecret>(transport.freshSecret),
  };
});

const vector = JSON.parse(
  readFileSync(new URL("../../../contracts/fixtures/pkce.json", import.meta.url), "utf8"),
) as PKCE;

test("sign-in PKCE matches RFC 7636 Appendix B", () => {
  expect(isVerifier(vector.verifier)).toBe(true);
  expect(vector.codeChallengeMethod).toBe("S256");
  expect(pkce(vector.verifier)).toBe(vector.codeChallenge);
});

function expectPair(pair: PKCE) {
  const bytes = Buffer.from(pair.verifier, "base64url");
  expect(bytes).toHaveLength(32);
  expect(pair.verifier).toBe(bytes.toString("base64url"));
  expect(pair.codeChallengeMethod).toBe("S256");
  expect(pkce(pair.verifier)).toBe(pair.codeChallenge);
  expect(Object.isFrozen(pair)).toBe(true);
}

test("createPKCE returns fresh immutable S256 pairs", () => {
  const first = createPKCE();
  const second = createPKCE();
  expectPair(first);
  expectPair(second);
  expect(first.verifier).not.toBe(second.verifier);
  expect(first.codeChallenge).not.toBe(second.codeChallenge);
});

test("the PKCE Effect generates a fresh pair on each run", () => {
  const random = vi.mocked(freshSecret);
  random.mockClear();
  const makePair = createEffectPKCE();
  expect(random).not.toHaveBeenCalled();

  const first = Effect.runSync(makePair);
  const second = Effect.runSync(makePair);
  expectPair(first);
  expectPair(second);
  expect(first.verifier).not.toBe(second.verifier);
  expect(first.codeChallenge).not.toBe(second.codeChallenge);
  expect(random).toHaveBeenCalledTimes(2);
});

test("PKCE generation reports randomness failure as unavailable", () => {
  const random = vi.mocked(freshSecret);
  const failRandom = () => {
    throw new Error("private random source details");
  };
  random.mockImplementationOnce(failRandom).mockImplementationOnce(failRandom);

  expect(() => createPKCE()).toThrow(new HeimdallError("unavailable"));
  expect(Effect.runSync(Effect.flip(createEffectPKCE()))).toEqual(new HeimdallError("unavailable"));
});
