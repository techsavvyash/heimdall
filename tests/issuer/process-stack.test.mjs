import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { issuerEnvironment, issuerImages } from "./lifecycle.mjs";
import { withProcessIssuer } from "./process-stack.mjs";

test("the single-container build uses the repository's PostgreSQL and ZITADEL pins", async () => {
  const dockerfile = await readFile(new URL("Dockerfile", import.meta.url), "utf8");
  for (const [service, stage] of [
    ["postgres", "database"],
    ["zitadel", "issuer"],
  ]) {
    assert(dockerfile.split("\n").includes(`FROM ${issuerImages[service]} AS ${stage}`));
  }
});

test("the issuer environment separates the provider origin from the listener and database ports", () => {
  const environment = issuerEnvironment(new URL("https://127.0.0.1:49152"), {
    port: 8080,
    databaseHost: "postgres",
    databasePort: 5432,
    rootPassword: "test-bootstrap-password",
    bootstrap: "/bootstrap",
  });
  assert.equal(environment.ZITADEL_EXTERNALDOMAIN, "127.0.0.1");
  assert.equal(environment.ZITADEL_EXTERNALPORT, "49152");
  assert.equal(environment.ZITADEL_EXTERNALSECURE, "true");
  assert.equal(environment.ZITADEL_PORT, "8080");
  assert.equal(environment.ZITADEL_DATABASE_POSTGRES_HOST, "postgres");
  assert.equal(environment.ZITADEL_DATABASE_POSTGRES_PORT, "5432");
  assert.equal(environment.ZITADEL_FIRSTINSTANCE_PATPATH, "/bootstrap/admin.pat");
  assert.equal(environment.ZITADEL_FIRSTINSTANCE_LOGINCLIENTPATPATH, "/bootstrap/login.pat");
  assert.equal(
    environment.ZITADEL_OIDC_DEFAULTLOGINURLV2,
    "https://127.0.0.1:49152/ui/v2/login/login?authRequest=",
  );
});

test("a canceled run never enters its callback", async () => {
  const reason = new Error("Canceled before fixture setup");
  await assert.rejects(
    withProcessIssuer(() => assert.fail("invoked canceled callback"), {
      signal: AbortSignal.abort(reason),
    }),
    (error) => error === reason,
  );
});
