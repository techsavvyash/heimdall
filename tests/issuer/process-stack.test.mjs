import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { issuerEnvironment } from "./lifecycle.mjs";
import { withProcessIssuer } from "./process-stack.mjs";

test("the single-container build uses the repository's service pins", async () => {
  const [dockerfile, versions] = await Promise.all([
    readFile(new URL("Dockerfile", import.meta.url), "utf8"),
    readFile(new URL("../../deploy/verification/versions.json", import.meta.url), "utf8").then(
      JSON.parse,
    ),
  ]);
  for (const [service, stage] of [
    ["postgres", "database"],
    ["zitadel", "issuer"],
    ["openfga", "openfga"],
  ]) {
    assert(dockerfile.split("\n").includes(`FROM ${versions[service].image} AS ${stage}`));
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

test("qualification runs all private probes in order and stops on failure", async (t) => {
  const dockerfile = await readFile(new URL("Dockerfile", import.meta.url), "utf8");
  const entry = dockerfile.split("COPY <<'NODE' /app/qualification.mjs\n")[1]?.split("\nNODE\n")[0];
  assert(entry, "Expected an embedded qualification entrypoint");

  const dir = await mkdtemp(join(tmpdir(), "heimdall-qualification-entry-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const entryPath = join(dir, "qualification.mjs");
  await writeFile(entryPath, entry);
  await mkdir(join(dir, "tests", "issuer"), { recursive: true });
  await mkdir(join(dir, "tests", "bindings"), { recursive: true });
  await mkdir(join(dir, "tests", "identity"), { recursive: true });
  const issuer = join(dir, "tests", "issuer", "probe.mjs");
  const binding = join(dir, "tests", "bindings", "probe.mjs");
  const identity = join(dir, "tests", "identity", "probe.mjs");
  const check = `
    import assert from "node:assert/strict";
    assert.deepEqual(process.argv.slice(2), ["--process"]);
    assert.equal(process.env.HEIMDALL_BINDING_DATABASE_URL, undefined);
    console.error("private diagnostic");
  `;
  await writeFile(issuer, check + 'console.log("issuer");');
  await writeFile(binding, check + 'console.log("binding");');
  const identityCheck =
    check +
    `
    assert.equal(process.env.HEIMDALL_TEST_IDENTITY_MIGRATE, "/app/heimdall-migrate");
  `;
  const proof = JSON.stringify({
    identityProof: {
      pairs: ["ts-ts", "ts-go", "go-ts", "go-go"],
      profiles: ["browser", "native", "cli"],
      checks: 1000,
      observations: 228,
    },
  });
  const printProof = `console.log(${JSON.stringify(proof)});`;
  await writeFile(identity, identityCheck + printProof);
  const authority = join(dir, "tests", "identity", "authority.mjs");
  const authorityProof = JSON.stringify({
    authorityProof: {
      pairs: ["ts-ts", "ts-go", "go-ts", "go-go"],
      checks: 1500,
      decisions: 500,
      events: 2400,
      observations: 168,
    },
  });
  const printAuthority = `console.log(${JSON.stringify(authorityProof)});`;
  await writeFile(authority, identityCheck + printAuthority);
  const policy = join(dir, "tests", "identity", "policy.mjs");
  const policyProof = JSON.stringify({
    policyProof: {
      pairs: ["ts-ts", "ts-go", "go-ts", "go-go"],
      checks: 2200,
      events: 6000,
      decisions: 2100,
      policyWrites: 220,
      completeBatches: 16,
      incompleteBatches: 8,
    },
  });
  const printPolicy = `console.log(${JSON.stringify(policyProof)});`;
  await writeFile(policy, identityCheck + printPolicy);
  const policyContract = join(dir, "tests", "identity", "policy-contract.mjs");
  const policyContractProof = JSON.stringify({ policyContractRecords: 62 });
  const printPolicyContract = `console.log(${JSON.stringify(policyContractProof)});`;
  await writeFile(policyContract, identityCheck + printPolicyContract);
  const operations = join(dir, "tests", "identity", "operations.mjs");
  const operationsProof = JSON.stringify({
    operationsProof: {
      pairs: ["ts-ts", "ts-go", "go-ts", "go-go"],
      checks: 1400,
      events: 3800,
      decisions: 1200,
      delivered: 3800,
      replayed: 300,
      observations: 40,
    },
  });
  const printOperations = `console.log(${JSON.stringify(operationsProof)});`;
  await writeFile(operations, identityCheck + printOperations);
  const execute = () =>
    promisify(execFile)(process.execPath, [entryPath], {
      cwd: dir,
      env: {
        HEIMDALL_BINDING_DATABASE_URL: "fixture-canary",
        HEIMDALL_TEST_IDENTITY_MIGRATE: "fixture-canary",
      },
      timeout: 5000,
    });

  const result = await execute();
  const previous = `issuer\nbinding\n${proof}\n${authorityProof}\n`;
  const afterPolicy = previous + policyProof + "\n";
  const afterContract = afterPolicy + policyContractProof + "\n";
  assert.equal(result.stdout, afterContract + operationsProof + "\n");
  assert.equal(result.stderr, "");

  for (const [name, script] of [
    ["missing", ""],
    ["extra", printOperations + 'console.log("private diagnostic");'],
    ["missing pair", printOperations.replace("go-go", "ts-ts")],
    ["incomplete checks", printOperations.replace("1400", "1199")],
    ["incomplete decisions", printOperations.replace("1200", "999")],
    ["missing receipts", printOperations.replaceAll("3800", "2999")],
    ["unreconciled delivery", printOperations.replace("3800", "3801")],
    ["too few retries", printOperations.replace("300", "199")],
    ["missing case", printOperations.replace("40}", "39}")],
    [
      "untrusted output",
      'console.error("Operations qualification failed at outage private diagnostic");process.exitCode=1;',
    ],
  ])
    await t.test("operations " + name, async () => {
      await writeFile(operations, identityCheck + script);
      await assert.rejects(execute, (error) => {
        assert.equal(error.stdout, afterContract);
        assert.equal(error.stderr, "The operations qualification did not complete successfully.\n");
        return true;
      });
    });
  await writeFile(operations, identityCheck + printOperations);
  for (const [name, script] of [
    ["missing", ""],
    ["incomplete", printPolicyContract.replace("62", "61")],
    ["extra output", printPolicyContract + 'console.log("private diagnostic");'],
    [
      "untrusted failure",
      printPolicyContract + 'console.error("private diagnostic");process.exitCode=1;',
    ],
  ])
    await t.test("policy contract " + name, async () => {
      await writeFile(policyContract, identityCheck + script);
      await assert.rejects(execute(), (failure) => {
        assert.equal(failure.code, 1);
        assert.equal(failure.stdout, afterPolicy);
        assert.equal(
          failure.stderr,
          "The policy contract qualification did not complete successfully.\n",
        );
        return true;
      });
    });
  await writeFile(policyContract, identityCheck + printPolicyContract);
  const policyFailure = "The public policy qualification did not complete successfully.";
  for (const [name, script, diagnostic = policyFailure] of [
    ["missing", ""],
    ["mixed", printPolicy + 'console.log("private diagnostic");'],
    ["wrong pairs", printPolicy.replace("go-go", "ts-ts")],
    ["too few checks", printPolicy.replace("2200", "1999")],
    ["missing events", printPolicy.replace("6000", "4200")],
    ["incomplete batches", printPolicy.replace("16", "15")],
    [
      "wrong stage",
      'console.error("Policy qualification failed at products private diagnostic");process.exitCode=1;',
    ],
    [
      "failed",
      printPolicy + 'console.error("Policy qualification failed at resources");process.exitCode=1;',
      "Policy qualification failed at resources",
    ],
  ])
    await t.test("policy " + name, async () => {
      await writeFile(policy, identityCheck + script);
      await assert.rejects(execute(), (failure) => {
        assert.equal(failure.code, 1);
        assert.equal(failure.stdout, previous);
        assert.equal(failure.stderr, diagnostic + "\n");
        return true;
      });
    });
  await writeFile(policy, identityCheck + printPolicy);
  const rejected = "The public authority qualification did not complete successfully.";
  for (const [name, script, diagnostic] of [
    ["missing", "", rejected],
    ["mixed", printAuthority + 'console.log("private diagnostic");', rejected],
    ["wrong pairs", printAuthority.replace("go-go", "go-ts"), rejected],
    ["incomplete", printAuthority.replace("1500", "1499"), rejected],
    ["unpaired decisions", printAuthority.replace("2400", "999"), rejected],
    [
      "missing live count",
      `console.log(${JSON.stringify(authorityProof.replace(',"observations":168', ""))});`,
      rejected,
    ],
    ["missing live case", printAuthority.replace("168", "167"), rejected],
    ["extra live case", printAuthority.replace("168", "169"), rejected],
    [
      "private observations",
      `console.log(${JSON.stringify(authorityProof.replace('"observations":168', '"observations":168,"records":["private diagnostic"]'))});`,
      rejected,
    ],
    [
      "wrong stage",
      'console.error("Authority qualification failed at tasks private diagnostic");process.exitCode=1;',
      rejected,
    ],
    [
      "failed",
      printAuthority +
        'console.error("Authority qualification failed at incompatible profile activation");process.exitCode=1;',
      "Authority qualification failed at incompatible profile activation",
    ],
  ])
    await t.test("authority " + name, async () => {
      await writeFile(authority, identityCheck + script);
      await assert.rejects(execute(), (failure) => {
        assert.equal(failure.code, 1);
        assert.equal(failure.stdout, `issuer\nbinding\n${proof}\n`);
        assert.equal(failure.stderr, diagnostic + "\n");
        return true;
      });
    });
  await writeFile(authority, identityCheck + printAuthority);
  await writeFile(issuer, check + 'console.log("issuer"); process.exitCode = 1;');
  await assert.rejects(execute(), (failure) => {
    assert.equal(failure.code, 1);
    assert.equal(failure.stdout, "issuer\n");
    assert.equal(failure.stderr, "The issuer qualification did not complete successfully.\n");
    return true;
  });

  await writeFile(
    issuer,
    check +
      'console.error("Issuer qualification failed at machine private diagnostic");' +
      'console.error("Issuer qualification failed at projection"); process.exitCode = 1;',
  );
  await assert.rejects(execute(), (failure) => {
    assert.equal(failure.code, 1);
    assert.equal(failure.stdout, "");
    assert.equal(failure.stderr, "Issuer qualification failed at projection\n");
    return true;
  });

  await writeFile(issuer, check + 'console.log("issuer");');
  await writeFile(
    binding,
    check +
      'console.error("Binding qualification failed ts issue result category");' +
      'console.error("Binding qualification failed private diagnostic"); process.exitCode = 1;',
  );
  await assert.rejects(execute(), (failure) => {
    assert.equal(failure.code, 1);
    assert.equal(failure.stdout, "issuer\n");
    assert.equal(failure.stderr, "Binding qualification failed ts issue result category\n");
    return true;
  });

  await writeFile(binding, check + 'console.log("binding");');
  const genericFailure = "The public identity qualification did not complete successfully.";
  for (const [name, script, diagnostic] of [
    ["missing proof", 'console.log("private diagnostic");', genericFailure],
    ["extra output", printProof + 'console.log("private diagnostic");', genericFailure],
    [
      "insufficient checks",
      `console.log(${JSON.stringify(proof.replace('"checks":1000', '"checks":999'))});`,
      genericFailure,
    ],
    [
      "incomplete pairs",
      `console.log(${JSON.stringify(proof.replace(',"go-go"', ""))});`,
      genericFailure,
    ],
    [
      "missing live count",
      `console.log(${JSON.stringify(proof.replace(',"observations":228', ""))});`,
      genericFailure,
    ],
    ["missing live case", printProof.replace("228", "227"), genericFailure],
    ["extra live case", printProof.replace("228", "229"), genericFailure],
    [
      "extra proof fields",
      `console.log(${JSON.stringify(proof.replace('"checks":1000', '"checks":1000,"details":"private diagnostic"'))});`,
      genericFailure,
    ],
    [
      "failed proof",
      printProof +
        'console.error("Identity qualification failed at immediate revocation in-flight browser work"); process.exitCode = 1;',
      "Identity qualification failed at immediate revocation in-flight browser work",
    ],
    [
      "unapproved diagnostic",
      'console.error("Identity qualification failed at private diagnostic"); process.exitCode = 1;',
      genericFailure,
    ],
  ]) {
    await t.test(name, async () => {
      await writeFile(identity, identityCheck + script);
      await assert.rejects(execute(), (failure) => {
        assert.equal(failure.code, 1);
        assert.equal(failure.stdout, "issuer\nbinding\n");
        assert.equal(failure.stderr, diagnostic + "\n");
        return true;
      });
    });
  }
});
