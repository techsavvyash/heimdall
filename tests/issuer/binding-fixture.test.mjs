import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { createBindingFixture } from "./binding-fixture.mjs";
import { withProcessIssuer } from "./process-stack.mjs";
import { withIssuer } from "./stack.mjs";

const withStack =
  process.env.HEIMDALL_ISSUER_TEST_MODE === "process" ? withProcessIssuer : withIssuer;

test("real issuer evidence binds client, provider session and independent machine slots", async () => {
  await withStack(async (stack) => {
    const fixture = await createBindingFixture(stack);
    const person = await fixture.human("binding-person");
    await assert.rejects(fixture.login({ ...person }, fixture.web), /Unknown issuer fixture human/);
    const web = await fixture.login(person, fixture.web);
    const native = await fixture.login(person, fixture.native);
    assert(fixture.web !== fixture.native, "Expected separate app client registrations");
    for (const [login, clientId] of [
      [web, fixture.web],
      [native, fixture.native],
    ]) {
      const { evidence } = login;
      assert(
        evidence.kind === "human" &&
          evidence.issuer === fixture.issuer &&
          evidence.subject === person.subject &&
          evidence.audience.includes(fixture.audience) &&
          evidence.clientId === clientId &&
          evidence.active === true &&
          evidence.expiresAt > Date.now() &&
          evidence.source === "authorization_code",
        "Expected verified fresh-login evidence for each client",
      );
    }
    await assert.rejects(fixture.refresh({ ...web }), /Unknown issuer fixture login/);

    // Hold a response verified while the session was still active and deliver
    // it only after the provider confirms session deletion.
    const received = await fixture.refresh(web);
    const release = Promise.withResolvers();
    const delivered = release.promise.then(() => received);
    try {
      await fixture.retireSession(web);
    } finally {
      release.resolve();
    }
    const refreshed = await delivered;
    assert(refreshed.refreshToken !== web.refreshToken, "Expected refresh token rotation");
    assert(
      refreshed.session.sessionId === web.session.sessionId &&
        refreshed.evidence.subject === web.evidence.subject &&
        refreshed.evidence.clientId === fixture.web &&
        refreshed.evidence.source === "refresh" &&
        refreshed.evidence.proofId === createHash("sha256").update(web.refreshToken).digest("hex"),
      "Expected evidence bound to the original refresh request",
    );
    assert(
      (await fixture.introspect(refreshed.accessToken)).active === false,
      "Held access token remained active after session deletion",
    );
    assert(
      (await fixture.introspect(native.accessToken)).active === true,
      "Independent client session lost access",
    );

    const primary = await fixture.machine("primary-slot");
    const independent = await fixture.machine("independent-slot");
    assert(primary.subject !== independent.subject && primary.keyId !== independent.keyId);
    await assert.rejects(fixture.mint({ ...primary }), /Unknown issuer fixture machine/);
    const primaryGrant = await fixture.mint(primary);
    await fixture.deleteKey(primary);
    const independentGrant = await fixture.mint(independent);
    for (const [grant, slot] of [
      [primaryGrant, primary],
      [independentGrant, independent],
    ]) {
      const { evidence } = grant;
      assert(
        evidence.kind === "machine" &&
          evidence.subject === slot.subject &&
          evidence.clientId === slot.subject &&
          evidence.audience.includes(fixture.audience) &&
          evidence.source === "machine_assertion" &&
          evidence.active === true,
        "Expected verified machine evidence for the matching slot",
      );
    }
    const proofs = [web, native, refreshed, primaryGrant, independentGrant].map(
      ({ evidence }) => evidence.proofId,
    );
    assert(
      proofs.every((proof) => /^[0-9a-f]{64}$/.test(proof)) &&
        new Set(proofs).size === proofs.length,
      "Expected distinct proof digests",
    );
  });
});
