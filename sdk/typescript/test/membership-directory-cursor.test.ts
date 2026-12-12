import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { RecordCipher } from "../src/internal/envelopes.js";
import { memberCursorScope, openMemberCursor } from "../src/internal/membership-directory.js";

const fixture = JSON.parse(
  readFileSync(
    new URL("../../../contracts/fixtures/membership-directory-cursor-v1.json", import.meta.url),
    "utf8",
  ),
);
test("opens the portable membership directory cursor through its exact expiry", () => {
  const key = Buffer.from(fixture.key, "base64url");
  const cipher = new RecordCipher("current", { directory: key, current: Buffer.alloc(32) });
  const binding = memberCursorScope(fixture.scope, fixture.binding);
  expect(binding.recordKey).toBe(fixture.recordKey);
  expect(openMemberCursor(cipher, binding, fixture.token, fixture.now)).toEqual(fixture.payload);
  expect(() => openMemberCursor(cipher, binding, fixture.token, fixture.now + 1)).toThrow(
    "invalid_argument",
  );
  expect(() =>
    openMemberCursor(cipher, binding, fixture.token, fixture.payload.issuedAt - 1),
  ).toThrow("invalid_argument");
  for (const variant of [
    memberCursorScope({ ...fixture.scope, environment: "other" }, fixture.binding),
    memberCursorScope({ ...fixture.scope, productId: "other" }, fixture.binding),
    memberCursorScope({ ...fixture.scope, workspaceId: "other" }, fixture.binding),
    memberCursorScope(fixture.scope, { ...fixture.binding, modelId: "other" }),
    memberCursorScope(fixture.scope, { ...fixture.binding, storeId: "other" }),
    memberCursorScope(fixture.scope, { ...fixture.binding, manifestVersion: 7 }),
  ]) {
    expect(() => openMemberCursor(cipher, variant, fixture.token, fixture.now)).toThrow(
      "invalid_argument",
    );
  }
});
