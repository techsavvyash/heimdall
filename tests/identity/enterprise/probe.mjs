import assert from "node:assert/strict";
import { waitFor } from "../../issuer/lifecycle.mjs";
import { withIssuer } from "../../issuer/stack.mjs";
import { withProcessIssuer } from "../../issuer/process-stack.mjs";
import { withEnterpriseDirectories } from "./fixture.mjs";
import { keycloakVersion } from "./keycloak.mjs";

const args = process.argv.slice(2);
const processMode = args.length === 1 && args[0] === "--process";
assert(
  args.length === 0 || processMode,
  "Usage: node tests/identity/enterprise/probe.mjs [--process]",
);
const run = processMode ? withProcessIssuer : withIssuer;
const controller = new AbortController();
const cancel = () => controller.abort();
process.once("SIGINT", cancel);
process.once("SIGTERM", cancel);
const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(240_000)]);
let stage = "issuer setup";
try {
  const observations = await run(
    async (stack) => {
      stage = "directory setup";
      return withEnterpriseDirectories(
        stack,
        {
          keycloakHome: process.env.HEIMDALL_TEST_KEYCLOAK_HOME,
          network: processMode ? "process" : "docker",
          signal,
        },
        async ({ directories }) => {
          // Each directory uses the same synthetic email but owns a distinct user and IdP.
          const { saml, oidc } = directories;
          assert.equal(saml.email, oidc.email);
          assert.notEqual(saml.subject, oidc.subject);
          for (const directory of [saml, oidc]) {
            stage = directory.protocol + " federation";
            const success =
              "https://enterprise-fixture.example.invalid/" + directory.protocol + "/complete";
            const failure =
              "https://enterprise-fixture.example.invalid/" + directory.protocol + "/refused";
            const authorization = await directory.beginIntent(success, failure);
            const callback = await directory.followRedirect(authorization, success);
            await directory.createFederatedSession(callback);
          }
          for (const [directory, sibling] of [
            [saml, oidc],
            [oidc, saml],
          ]) {
            const lifecycle = directory.protocol + " SCIM ";
            stage = lifecycle + "cross-directory credential refusal";
            const scim = directory.scim;
            assert([403, 404].includes(await scim.status(sibling.subject, sibling.organizationId)));
            stage = lifecycle + "create";
            const { id: subject } = await scim.create({
              email: "lifecycle-" + directory.protocol + "@example.invalid",
            });
            await scim.observe(subject, (user) => user.active === true);
            stage = lifecycle + "read-only credential refusal";
            assert.equal(await scim.readerMutationStatus(subject), 403);
            assert((await scim.lookup(subject)).active);
            stage = lifecycle + "update";
            await scim.patch(subject, [
              { op: "replace", path: "name.givenName", value: "Updated" },
            ]);
            await scim.observe(subject, (user) => user.name?.givenName === "Updated");
            stage = lifecycle + "disable";
            await scim.disable(subject);
            await scim.observe(subject, (user) => user.active === false);
            stage = lifecycle + "reactivate";
            await scim.activate(subject);
            await scim.observe(subject, (user) => user.active === true);
            stage = lifecycle + "activation evidence";
            let activation;
            await waitFor(
              async () => {
                activation = (await scim.events(subject)).find(
                  (event) => event.type === "user.reactivated",
                );
                return Boolean(activation);
              },
              "SCIM activation event",
              15_000,
              signal,
            );
            stage = lifecycle + "historical activation replay";
            await scim.disable(subject);
            const replay = (await scim.events(subject)).find(
              (event) => event.sequence === activation.sequence,
            );
            assert.deepEqual(replay, activation);
            await scim.observe(subject, (user) => user.active === false);
            stage = lifecycle + "delete";
            await scim.remove(subject);
            await waitFor(
              async () => (await scim.status(subject)) === 404,
              "SCIM deletion",
              15_000,
              signal,
            );
            assert((await sibling.scim.lookup(sibling.subject)).active);
          }
          return {
            keycloakVersion,
            sameEmailIndependentSubjects: true,
            saml: "verified",
            oidc: "verified",
            scopedScim: true,
            readerMutation: "refused",
            lifecycle: ["create", "update", "disable", "activate", "late-replay", "delete"],
          };
        },
      );
    },
    { signal, enterpriseDirectory: true },
  );
  console.log(JSON.stringify(observations));
} catch (error) {
  // Leave URLs, tokens, provider data, credentials and stack traces out of evidence.
  const message =
    error instanceof Error &&
    /^(?:ZITADEL fixture (?:GET|POST|PATCH|DELETE) refused with HTTP \d{3}(?: \(\d+\))?|Keycloak fixture configuration refused, HTTP \d{3})$/.test(
      error.message,
    )
      ? " " + error.message
      : "";
  console.error("Enterprise fixture failed during " + stage + "." + message);
  process.exitCode = 1;
} finally {
  process.removeListener("SIGINT", cancel);
  process.removeListener("SIGTERM", cancel);
}
