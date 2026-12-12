import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";

// ZITADEL acknowledges creation before the Login API can necessarily see its
// new user. Wait only for that fixture's initial read model. A sign-in,
// refresh, revocation, or authorization decision is never retried here.
export async function awaitCreatedHuman(read, timeoutMs = 5000) {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    const { status, body } = await read();
    if (status === 200) {
      assert.equal(body?.user?.state, "USER_STATE_ACTIVE", "New fixture user is not active");
      return;
    }
    assert(status === 404 && body?.code === 5, "Unexpected response preparing a fixture user");
    assert(performance.now() < deadline, "Created fixture user was never visible to login");
    await delay(40);
  }
}
