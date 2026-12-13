import assert from "node:assert/strict";
import test from "node:test";
import { awaitCreatedHuman, awaitCreatedKey } from "./provisioning.mjs";
const missing = { status: 404, body: { code: 5 } };
test("only an unprojected new user can delay the first session", async () => {
  let reads = 0;
  await awaitCreatedHuman(async () =>
    ++reads === 1 ? missing : { status: 200, body: { user: { state: "USER_STATE_ACTIVE" } } },
  );
  assert.equal(reads, 2);
  await assert.rejects(
    awaitCreatedHuman(async () => missing, 0),
    /never visible/,
  );
  for (const item of [
    { status: 403 },
    { status: 404, body: { code: 7 } },
    { status: 503 },
    { status: 200, body: { user: { state: "USER_STATE_INACTIVE" } } },
  ]) {
    let calls = 0;
    await assert.rejects(
      awaitCreatedHuman(async () => {
        calls++;
        return item;
      }),
    );
    assert.equal(calls, 1);
  }
});

test("fixture key setup waits only for the exact registered projection before the first grant", async () => {
  const expected = { id: "k", userId: "subject", organizationId: "org" };
  let reads = 0;
  await awaitCreatedKey(
    async () => (++reads === 1 ? { result: [] } : { result: [expected] }),
    expected,
  );
  assert.equal(reads, 2);
  // Pinned ZITADEL omits the repeated field when there is no projected key.
  reads = 0;
  await awaitCreatedKey(
    async () => (++reads === 1 ? { pagination: { appliedLimit: "2" } } : { result: [expected] }),
    expected,
  );
  assert.equal(reads, 2);
  await assert.rejects(
    awaitCreatedKey(async () => ({ result: [] }), expected, 0),
    /never visible/,
  );
  for (const item of [
    {},
    { pagination: { appliedLimit: "1" } },
    { pagination: { appliedLimit: "2", totalResult: "1" } },
    { pagination: { appliedLimit: "2" }, result: null },
    { result: "unexpected" },
    { result: [expected, expected] },
    { result: [{ ...expected, id: "other" }] },
    { result: [{ ...expected, userId: "other" }] },
    { result: [{ ...expected, organizationId: "other" }] },
  ]) {
    let calls = 0;
    await assert.rejects(
      awaitCreatedKey(async () => {
        calls++;
        return item;
      }, expected),
    );
    assert.equal(calls, 1);
  }
  await assert.rejects(
    awaitCreatedKey(async () => {
      throw new Error("unavailable");
    }, expected),
    /unavailable/,
  );
});
