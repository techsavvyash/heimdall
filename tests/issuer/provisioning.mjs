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

// Creating a machine key and projecting it for issuer reads are distinct steps.
// Only poll the read-only key lookup. Never replay a grant or retry a denial.
export async function awaitCreatedKey(read, expected, timeoutMs = 5000) {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    const page = await read();
    // An empty v2 list omits result and the zero total. Recognize only the
    // expected page from this registration query, never an arbitrary object.
    const empty =
      page.pagination?.appliedLimit === "2" &&
      page.pagination.totalResult === undefined &&
      !Object.hasOwn(page, "result");
    const result = empty ? [] : page.result;
    assert(Array.isArray(result) && result.length <= 1, "Unexpected issuer key search result");
    if (result.length === 1) {
      const [key] = result;
      assert(
        key?.id === expected.id &&
          key.userId === expected.userId &&
          key.organizationId === expected.organizationId,
        "Projected fixture key belongs to a different registration",
      );
      return;
    }
    assert(performance.now() < deadline, "Created fixture key was never visible");
    await delay(40);
  }
}
