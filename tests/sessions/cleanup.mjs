import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const expected = JSON.parse(
  await readFile(
    new URL("../../contracts/fixtures/sessions/provider-cleanup.json", import.meta.url),
    "utf8",
  ),
);

function waitForDispatch(gate, running) {
  return Promise.race([
    gate.arrived,
    running.then(() => {
      throw new Error("Expected provider request was not dispatched");
    }),
  ]);
}

export async function verifyProviderCleanup({
  lab,
  issuer,
  first,
  second,
  deployment,
  send,
  value,
  refuse,
  issue,
  using,
  actor,
  operator,
}) {
  const isolated = { ...deployment, environment: deployment.environment + "-cleanup" };
  const make = (peer, clientId, subject = "mira", scope = isolated) =>
    issue(peer, clientId, subject, { deployment: scope });
  const token = (session) => session.request.issue.tokens.refreshToken;
  const expectUsable = async (session) => {
    assert.equal(issuer.refreshable(token(session)), true, "independent refresh grant was changed");
    await value(second, "use", using(session));
  };
  function command(operationId, target) {
    return { deployment: isolated, target, actor, operationId };
  }
  const cleanup = (peer, request) => value(peer, "cleanupOperation", request);

  const lostDevice = await make(first, "mobile");
  const sibling = await make(second, "mobile");
  const otherClient = await make(first, "web");
  const otherProduct = await make(second, "mobile", "mira", { ...isolated, productId: "support" });
  const otherEnvironment = await make(second, "mobile", "mira", {
    ...isolated,
    environment: isolated.environment + "-secondary",
  });
  const one = command("cleanup-device", lostDevice.familyId);
  const cutoff = await value(first, "revoke", one);
  issuer.setRevocationAvailable(false);
  const provider = issuer.holdRevoke(token(lostDevice));
  const attempt = cleanup(first, one);
  try {
    await waitForDispatch(provider, attempt);
    await refuse(second, "use", using(lostDevice), expected.localDenial);
    await refuse(second, "refresh", using(lostDevice), expected.localDenial);
    assert.equal(
      issuer.refreshable(token(lostDevice)),
      true,
      "provider blocked before local cutoff",
    );
  } finally {
    provider.release();
    try {
      assert.equal(await attempt, expected.single.outage);
    } finally {
      issuer.setRevocationAvailable(true);
    }
  }
  const fresh = await make(second, "mobile");
  const maintenance = { deployment: isolated, clientId: "mobile" };
  await refuse(
    second,
    "retryProviderCleanup",
    { ...maintenance, actor },
    expected.maintenanceDenied,
  );
  assert.equal(
    await value(second, "retryProviderCleanup", { ...maintenance, actor: operator }),
    expected.single.retry,
  );
  assert.equal(issuer.refreshable(token(lostDevice)), false, "exact grant cleanup did not happen");
  assert.deepEqual(await value(second, "revoke", one), { ...cutoff, replayed: true });
  assert.equal(await cleanup(first, one), expected.single.replay);
  for (const untouched of [sibling, otherClient, otherProduct, otherEnvironment, fresh])
    await expectUsable(untouched);

  const rotating = await make(second, "web");
  const exchange = issuer.holdRefresh(token(rotating));
  const completed = send(first, "refresh", using(rotating));
  let verification;
  try {
    await waitForDispatch(exchange, completed);
    const successor = issuer.successor(token(rotating));
    verification = issuer.holdAccess(successor.accessToken);
    exchange.release();
    await waitForDispatch(verification, completed);
    const request = command("cleanup-returned-rotation", rotating.familyId);
    await value(second, "revoke", request);
    assert.equal(await cleanup(second, request), expected.capturedRotation.result);
    assert.equal(
      issuer.refreshable(successor.refreshToken),
      false,
      "sealed successor was not revoked",
    );
  } finally {
    exchange.release();
    verification?.release();
    assert.equal((await completed).error, expected.localDenial);
  }

  const lost = await make(first, "cli");
  issuer.loseRotation(token(lost));
  await refuse(second, "refresh", using(lost), "unavailable");
  const missing = command("cleanup-lost-rotation", lost.familyId);
  await value(first, "revoke", missing);
  assert.equal(await cleanup(second, missing), expected.lostRotation.beforeDeadline);
  await lab.admin.query(
    "UPDATE heimdall_bindings.families SET refresh_deadline=1 WHERE family_id=$1",
    [lost.familyId],
  );
  assert.equal(await cleanup(first, missing), expected.lostRotation.result);
  assert.equal(await cleanup(second, missing), expected.lostRotation.replay);
  assert.equal(issuer.refreshable(issuer.successor(token(lost)).refreshToken), true);
  await refuse(second, "use", using(lost), expected.localDenial);

  const arriving = await make(second, "web");
  const late = issuer.holdRefresh(token(arriving));
  const rotation = send(first, "refresh", using(arriving));
  const recovering = command("cleanup-late-rotation", arriving.familyId);
  try {
    await waitForDispatch(late, rotation);
    await value(second, "revoke", recovering);
    await lab.admin.query(
      "UPDATE heimdall_bindings.families SET refresh_deadline=1 WHERE family_id=$1",
      [arriving.familyId],
    );
    assert.equal(await cleanup(second, recovering), expected.lateRotation.beforeCapture);
  } finally {
    late.release();
    assert.equal((await rotation).error, expected.localDenial);
  }
  assert.equal(await cleanup(first, recovering), expected.lateRotation.afterCapture);
  assert.equal(issuer.refreshable(issuer.successor(token(arriving)).refreshToken), false);

  const others = await Promise.all(
    Array.from({ length: 8 }, (_, i) => make(second, "mobile", `subject-${i}`)),
  );
  const clientCut = { ...command("cleanup-client", "mobile"), actor: operator };
  await value(first, "revokeByClient", clientCut);
  assert.equal(await cleanup(first, clientCut), expected.client.firstBatch);
  assert.equal(await cleanup(second, clientCut), expected.client.laterBatch);
  for (const terminated of [sibling, fresh, ...others]) {
    assert.equal(issuer.refreshable(token(terminated)), false, "client grant was not revoked");
    await refuse(first, "use", using(terminated), expected.localDenial);
  }
  for (const untouched of [otherClient, otherProduct, otherEnvironment])
    await expectUsable(untouched);
}
