// This file is also executed as a consumer of the packed npm artifact with no network.
import {
  createTestHeimdall,
  UnsupportedTestFeatureError,
} from "@techsavvyash/heimdall-sdk/testing";
import { HeimdallError } from "@techsavvyash/heimdall-sdk";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
const { manifest, options, at, workspace, actions } = JSON.parse(readFileSync(0, "utf8"));
let now = at;
const fake = createTestHeimdall(JSON.stringify(manifest), { ...options, clock: () => now });
const call = { signal: AbortSignal.timeout(10000) };
const actor = await fake.authenticate("reader", call);
const tenant = fake.tenant(workspace);
const [read, write] = actions;
async function category(operation) {
  try {
    await operation();
  } catch (error) {
    if (error instanceof HeimdallError) return error.code;
    throw error;
  }
  throw new Error("Expected an explicit refusal");
}
const check = () => tenant.can(actor, read, call);
const report = {
  roles: await tenant.roles(actor, call),
  decisions: await tenant.checkPermissions(actor, actions, call),
  permissions: await tenant.permissions(actor, call),
  allowed: await check(),
  denied: await tenant.can(actor, write, call),
  require: await category(() => tenant.require(actor, write, call)),
  invalid: await category(() => tenant.can(actor, "unknown.permission", call)),
  missing: await category(() => fake.authenticate("unlisted", call)),
};
await tenant.require(actor, read, call);
for (const stage of ["authorization", "audit"]) {
  fake.setFailure(stage, true);
  report[stage] = await category(check);
  fake.setFailure(stage, false);
}
now = at + options.identityFreshnessMs - 1;
report.before = await check();
now++;
report.stale = await category(check);
now = options.identities[0].expiresAt;
report.expired = await category(check);
assert.throws(() => tenant.resource("invoice", "example"), UnsupportedTestFeatureError);
console.log(JSON.stringify({ ...report, unsupported: true, pid: process.pid }));
