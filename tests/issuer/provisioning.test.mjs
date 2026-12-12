import assert from "node:assert/strict";
import test from "node:test";
import { awaitCreatedHuman } from "./provisioning.mjs";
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
