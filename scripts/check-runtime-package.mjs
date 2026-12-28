import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
const root = resolve(import.meta.dirname, "..");
const scratch = mkdtempSync(join(tmpdir(), "heimdall-consumer-"));
const work = join(scratch, "promise");
const run = (command, args, cwd = work) => execFileSync(command, args, { cwd, stdio: "pipe" });
const supplyChainPolicy = "minimumReleaseAge: 43200\nminimumReleaseAgeStrict: true\n";
const compilerOptions = {
  target: "ES2023",
  module: "NodeNext",
  moduleResolution: "NodeNext",
  strict: true,
  noEmit: true,
  types: [],
  lib: ["ES2024", "DOM"],
};
const tsc = join(root, "node_modules", ".bin", "tsc");
try {
  mkdirSync(work);
  const archivePath = process.argv[2];
  let tarPath;
  if (archivePath) {
    tarPath = resolve(archivePath);
  } else {
    const archive = join(work, "archive");
    mkdirSync(archive);
    run(
      "pnpm",
      ["--filter", "@techsavvyash/heimdall-sdk", "pack", "--pack-destination", archive],
      root,
    );
    const tarball = readdirSync(archive).find((name) => name.endsWith(".tgz"));
    if (!tarball) throw new Error("Package tarball missing");
    tarPath = join(archive, tarball);
  }
  const metadata = JSON.parse(readFileSync(join(root, "sdk/typescript/package.json"), "utf8"));
  if (basename(tarPath) !== `techsavvyash-heimdall-sdk-${metadata.version}.tgz`)
    throw new Error("Package version mismatch");
  const packedMetadata = JSON.parse(run("tar", ["-xOzf", tarPath, "package/package.json"]));
  for (const field of [
    "name",
    "version",
    "private",
    "engines",
    "exports",
    "bin",
    "dependencies",
    "peerDependencies",
    "peerDependenciesMeta",
  ]) {
    assert.deepEqual(packedMetadata[field], metadata[field], `Unexpected packed package ${field}`);
  }
  assert(
    !Object.hasOwn(packedMetadata.dependencies, "effect"),
    "The SDK must share the host's Effect",
  );
  assert.notEqual(packedMetadata.peerDependenciesMeta?.effect?.optional, true);
  for (const entry of run("tar", ["-tzf", tarPath]).toString().trim().split("\n")) {
    if (entry === "package/package.json") continue;
    if (!/^package\/dist\/(?:[\w.-]+\/)*[\w.-]+\.(?:js|ts|js\.map|ts\.map)$/.test(entry))
      throw new Error("Unexpected package path");
  }
  writeFileSync(
    join(work, "package.json"),
    JSON.stringify({
      type: "module",
      dependencies: { "@techsavvyash/heimdall-sdk": "file:" + tarPath },
    }),
  );
  writeFileSync(join(work, "pnpm-workspace.yaml"), supplyChainPolicy);
  run("pnpm", ["install", "--prefer-offline", "--ignore-scripts"]);
  const setup = join(work, "node_modules", ".bin", "heimdall-setup");
  assert.equal(run(setup, ["--version"]).toString(), metadata.version + "\n");
  assert.throws(() => run(setup, ["--version", "--status"]), { status: 1 });
  writeFileSync(
    join(work, "tsconfig.json"),
    JSON.stringify({
      compilerOptions,
      files: ["consumer.ts"],
    }),
  );
  writeFileSync(
    join(work, "consumer.ts"),
    `import { createHeimdall, createPKCE, auditEventDigest, type OAuthResourceOptions, type OAuthPrincipal, type PKCE, type Principal, type RuntimeOptions, type MembershipImportInput, type MembershipImportPolicy, type MembershipStatus, type WorkspaceRetirementStatus, type SignInProgress, type MemberPage, type SessionCredential, type SessionStatus, type ExecutionCredential, type ExecutionPrincipal, type ExecutionReceipt } from '@techsavvyash/heimdall-sdk';
import { createPostgresStorage } from '@techsavvyash/heimdall-sdk/postgres';
import { createTestHeimdall, type TestHeimdallOptions } from '@techsavvyash/heimdall-sdk/testing';
// @ts-expect-error Test factories are only available from the explicit testing entry.
import { createTestHeimdall as leakedTestFactory } from '@techsavvyash/heimdall-sdk';
declare const fixtures: TestHeimdallOptions;
const stub = createTestHeimdall('manifest',fixtures);
const testActor:Promise<Principal> = stub.authenticate('reader',{signal:new AbortController().signal});
void testActor;
declare const pool: Parameters<typeof createPostgresStorage>[0];
const storage = createPostgresStorage(pool,{productId:'ledger',environment:'production',auditSinks:['siem']});
void storage;
declare const config: string, manifest: string, options: RuntimeOptions;
const signal = new AbortController().signal;
const runtime = await createHeimdall(config, manifest, options, {signal});
const principal: Principal = await runtime.tokens.verify('access-token', {signal});
const digest: string = auditEventDigest({});
const pkce: PKCE = createPKCE();
const challengeMethod: 'S256' = pkce.codeChallengeMethod;
const resource = 'https://service.example/mcp';
const oauth: OAuthResourceOptions = {
  resource, clients: [{clientId: 'tool', sessionClientId:'native', permissions:{'invoice.read':'invoices.read'}}],
  resolveSession: async (grant, signal) => {
    const key: string = grant.tokenDigest;
    void key; void signal;
    return null;
  },
};
void challengeMethod; void oauth;
if (runtime.oauth) {
  const scoped: OAuthPrincipal = await runtime.oauth.authenticate({resource, accessToken:'fixture'},{signal});
  await runtime.tenant('acme').require(scoped,'invoice.read',{signal});
  // @ts-expect-error A resource-specific grant cannot administer sessions.
  await runtime.sessions!.list(scoped,'user',{signal});
}
const importPolicy: MembershipImportPolicy = async (scope) => scope.workspaceId === 'acme';
options.authorizeMembershipImport = importPolicy;
const input: MembershipImportInput = {
  target: {issuer: 'https://accounts.example.test', subject: 'member'}, roles: ['viewer'], idempotencyKey: 'import-1',
};
const imported: Promise<MembershipStatus> = runtime.tenant('acme').memberships!.importMember('operator-token', input, {signal});
const ownerImport: Promise<MembershipStatus> = runtime.tenant('acme').memberships!.importOwner('operator-token', input, {signal});
const retirement: Promise<WorkspaceRetirementStatus> = runtime.tenant('acme').retire!(principal, {idempotencyKey: 'retire-1'}, {signal});
void imported; void ownerImport; void retirement;
void principal; void digest;
declare const handle: SessionCredential;
const challenge: Promise<SignInProgress> = runtime.signIn!.begin({clientId:'app', browserBinding:'browser', intent:'sign-in'}, {signal});
const authenticated: Principal = await runtime.authenticate!(handle, {signal});
const revoked: Promise<SessionStatus> = runtime.sessions!.revoke(authenticated, 'session', {signal, idempotencyKey:'request'});
const members: Promise<MemberPage> = runtime.tenant('acme').memberships!.list(authenticated, {limit:10, signal});
void challenge; void revoked; void members;
declare const workload: ExecutionCredential;
const receipt: ExecutionReceipt = await runtime.executions!.bind(workload,{operationId:'bind-1'},{signal});
const agent: ExecutionPrincipal = await runtime.executions!.authenticate(workload,{signal});
await runtime.tenant('acme').resource('invoice','item').require(agent, 'read', {signal});
await runtime.tenant('acme').delegations!.revoke(agent, {operationId:'end-1',grantId:'grant-1',expectedRevision:receipt.revision},{signal});
await runtime.agents!.register(authenticated,{operationId:'register-1'},{signal});
// @ts-expect-error Administrative control needs a directly authenticated human.
await runtime.agents!.register(agent,{operationId:'register-2'},{signal});
// @ts-expect-error A grant selector alone carries no proof of task isolation.
await runtime.executions!.authenticate({executionId:'task'},{signal});
// @ts-expect-error Raw access tokens cannot be passed as bound session credentials.
runtime.authenticate!('access-token', {signal});
// @ts-expect-error Unverified session references cannot administer another user's sessions.
runtime.sessions!.revokeAll(handle, 'subject', {signal, idempotencyKey:'request'});
// @ts-expect-error Caller-created objects lack verified principal provenance.
const forged: Principal = {issuer:'x',subject:'x',kind:'human',productId:'x',environment:'x',policyVersion:'x',identityValidatedAt:0,expiresAt:1};
void forged;
`,
  );
  writeFileSync(
    join(work, "probe.mjs"),
    `import {createHeimdall,createPKCE,HeimdallError,auditEventDigest} from '@techsavvyash/heimdall-sdk';
import * as production from '@techsavvyash/heimdall-sdk';
import {createTestHeimdall} from '@techsavvyash/heimdall-sdk/testing';
if ('createTestHeimdall' in production || typeof createTestHeimdall !== 'function')
  throw new Error('testing entry point leaked or missing');
import {createPostgresStorage} from '@techsavvyash/heimdall-sdk/postgres';
import {verifySessionStore} from '@techsavvyash/heimdall-sdk/sessionstoretest';
import {setupProduct,inspectModelRollout,recoverWorkspaceRetirement} from '@techsavvyash/heimdall-sdk/provisioning';
if (createPKCE().codeChallengeMethod !== 'S256') throw new Error('Missing PKCE generator');
if (typeof setupProduct !== 'function') throw new Error('missing provisioning export');
if (typeof recoverWorkspaceRetirement !== 'function') throw new Error('missing workspace retirement recovery export');
if (typeof inspectModelRollout !== 'function') throw new Error('missing rollout inspection export');
if (typeof verifySessionStore !== 'function') throw new Error('missing session store conformance export');
const storage = createPostgresStorage({connect(){}},{productId:'ledger',environment:'production',auditSinks:[]});
if(!Object.isFrozen(storage) || typeof storage.appendAudit !== 'function') throw new Error('Missing PostgreSQL factory');
if(typeof createHeimdall !== 'function' || typeof auditEventDigest({}) !== 'string') throw new Error('Missing runtime exports');
try {
 await createHeimdall('{}','{}',{}, {signal:new AbortController().signal});
 throw new Error('Accepted invalid configuration');
} catch(error) {
 if(!(error instanceof HeimdallError) || error.code !== 'invalid_argument') throw error;
}
`,
  );
  run(tsc, ["-p", join(work, "tsconfig.json")]);
  run(process.execPath, [join(work, "probe.mjs")]);

  // Install in sibling projects so no consumer can resolve another's node_modules.
  // Exercise both the SDK build pin and a different host admitted by the age policy.
  const baseline = checkEffectConsumer(
    tarPath,
    metadata.name,
    metadata.devDependencies.effect,
    !archivePath,
  );
  const host = checkEffectConsumer(tarPath, metadata.name, metadata.peerDependencies.effect, false);
  assert.equal(baseline, metadata.devDependencies.effect);
  assert.notEqual(host, baseline, "The Effect host compatibility test needs a second version");
  console.log(
    `Runtime package: Promise and Effect (${baseline}, ${host}) installs, declarations, principal provenance and audited enforcement passed`,
  );
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

function checkEffectConsumer(tarPath, name, effect, checkWorkspace) {
  const consumer = mkdtempSync(join(scratch, "effect-"));
  writeFileSync(
    join(consumer, "package.json"),
    JSON.stringify({
      type: "module",
      dependencies: { [name]: "file:" + tarPath, effect },
    }),
  );
  writeFileSync(join(consumer, "pnpm-workspace.yaml"), supplyChainPolicy);
  run(
    "pnpm",
    ["install", "--prefer-offline", "--ignore-scripts", "--strict-peer-dependencies"],
    consumer,
  );
  const installed = JSON.parse(
    readFileSync(join(consumer, "node_modules/effect/package.json"), "utf8"),
  );
  writeFileSync(
    join(consumer, "tsconfig.json"),
    JSON.stringify({ compilerOptions, files: ["minimal.mts", "consumer.ts", "guide.ts"] }),
  );
  writeFileSync(
    join(consumer, "minimal.mts"),
    `import { Heimdall } from "@techsavvyash/heimdall-sdk/effect"
import * as Effect from "effect/Effect"
export const read = Effect.gen(function* () { return yield* Heimdall })
`,
  );
  writeFileSync(
    join(consumer, "consumer.ts"),
    `import { Effect, type Scope } from 'effect';
import { Heimdall, HeimdallError, makeHeimdall, createPKCE, type PKCE, type OAuthPrincipal, type EffectHeimdall, type Principal } from '@techsavvyash/heimdall-sdk/effect';
import { type Principal as PromisePrincipal, type RuntimeOptions, type MembershipStatus, type SignInProgress, type SessionCredential, type SessionStatus, type MemberPage, type ExecutionPrincipal, type ExecutionCredential, type ExecutionReceipt } from '@techsavvyash/heimdall-sdk';
declare const config: string, manifest: string, options: RuntimeOptions;
declare const promisePrincipal: PromisePrincipal, handle: SessionCredential;
declare const workload: ExecutionCredential;
declare const otherBrand: unique symbol;
declare const incompatible: Omit<Principal, symbol> & { readonly [otherBrand]: true };
const make: Effect.Effect<EffectHeimdall, HeimdallError, Scope.Scope> =
  makeHeimdall(config, manifest, options);
const program = Effect.gen(function* () {
  const service = yield* Heimdall;
  const verify: Effect.Effect<Principal, HeimdallError> = service.tokens.verify('access-token');
  const checked: PromisePrincipal = yield* verify;
  const tenant = yield* service.tenant('acme');
  yield* tenant.can(checked, 'invoice.approve');
  const pkce: PKCE = yield* createPKCE();
  if (service.oauth) {
    const scoped: OAuthPrincipal = yield* service.oauth.authenticate({resource:'https://service.example/mcp',accessToken:'fixture'});
    yield* tenant.require(scoped, 'invoice.read');
    // @ts-expect-error OAuth actors are restricted to direct tenant permission checks.
    yield* tenant.roles(scoped);
  }
  void pkce;
  yield* tenant.require(promisePrincipal, 'invoice.approve');
  if (service.agents && service.executions && tenant.delegations && tenant.instructions) {
    const confirmed: Effect.Effect<ExecutionReceipt,HeimdallError> =
      service.executions.bind(workload,{operationId:'bind-1'});
    yield* confirmed;
    const who: ExecutionPrincipal = yield* service.executions.authenticate(workload);
    yield* tenant.resource('invoice','record').require(who,'read');
    yield* tenant.instructions.authorize(checked,{operationId:'op',instructionId:'job',executor:{issuer:who.issuer,subject:who.subject,kind:who.kind},target:{permission:'invoice.read'},expiresAt:1});
    yield* service.agents.register(checked,{operationId:'register-1'});
    // @ts-expect-error An isolated execution cannot administer the credential registry.
    yield* service.agents.register(who,{operationId:'register-2'});
  }
  if (service.authenticate && service.sessions && service.signIn && tenant.memberships) {
    const signin: Effect.Effect<SignInProgress, HeimdallError> =
      service.signIn.begin({clientId:'app', browserBinding:'browser', intent:'sign-in'});
    const active: Principal = yield* service.authenticate(handle);
    const members: Effect.Effect<MemberPage, HeimdallError> = tenant.memberships.list(active, {limit:10});
    const logout: Effect.Effect<SessionStatus, HeimdallError> =
      service.sessions.revokeByClient(active, 'client', {idempotencyKey:'request'});
    void signin; void members; void logout;
    // @ts-expect-error The credential alone cannot stand in for an authorized actor.
    yield* service.sessions.revoke(handle, 'session', {idempotencyKey:'request'});
  }
  const transfer: Effect.Effect<MembershipStatus, HeimdallError> | undefined =
    tenant.memberships?.transferOwnership(checked, { target: { issuer: 'https://identity.example.test', subject: 'next-owner' }, idempotencyKey: 'transfer-1' });
  const browser = yield* service.createSessions({ callbackUrl: 'https://app.example.test/auth/callback', zitadelAPIAudience: 'zitadel', returnTo: '/' });
  const redirect: Effect.Effect<Response, HeimdallError> = browser.start(new Request('https://app.example.test'));
  const exportPage: Effect.Effect<string, HeimdallError> | undefined =
    service.exportManagedPage?.('verified-operator-bearer', { kind: 'workspaces', workspaceId: null, limit: 10, after: null, operationId: 'export-1' });
  void transfer; void redirect; void exportPage;
  // @ts-expect-error A different principal's provenance is incompatible.
  yield* tenant.can(incompatible, 'invoice.approve');
  // @ts-expect-error Unverified fields cannot stand in for SDK provenance.
  yield* tenant.resource('invoice', 'invoice-42').can({issuer:'x',subject:'x',kind:'human',productId:'x',environment:'x',policyVersion:'x',identityValidatedAt:0,expiresAt:1}, 'approve');
  // @ts-expect-error The verification failure channel cannot be erased.
  const infallible: Effect.Effect<Principal> = verify;
  void infallible;
});
void make;
void Effect.provide(program, Heimdall.layer(config, manifest, options));
`,
  );
  const guide = readFileSync(join(root, "docs/content/guides/sdk/effect.md"), "utf8");
  const examples = Array.from(guide.matchAll(/^```ts\n([\s\S]+?)^```$/gm));
  assert.equal(
    examples.length,
    1,
    "Expected the scoped Effect guide to contain one TypeScript example",
  );
  writeFileSync(join(consumer, "guide.ts"), examples[0][1]);
  run(tsc, ["-p", join(consumer, "tsconfig.json")], consumer);
  const fixture = (name) =>
    JSON.parse(readFileSync(join(root, "contracts", "fixtures", name), "utf8"));
  writeFileSync(
    join(consumer, "fixtures.json"),
    JSON.stringify({
      base: fixture("configuration-v1.json"),
      identity: fixture("identity-status.json")[0],
      model: fixture("tenant-model-v1.json")[0].expected.model,
      oidc: fixture("oidc-discovery.json"),
      token: fixture("token-verification.json"),
    }),
  );
  writeFileSync(
    join(consumer, "probe.mjs"),
    `import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { Effect } from 'effect';
import fixtures from './fixtures.json' with { type: 'json' };
const local = process.argv[2];
const sdk = '@techsavvyash/heimdall-sdk';
const effectEntry = local ? pathToFileURL(join(local, 'effect.js')).href : import.meta.resolve(sdk + '/effect');
const rootEntry = local ? pathToFileURL(join(local, 'index.js')).href : sdk;
const { Heimdall, HeimdallError, makeHeimdall, createPKCE } = await import(effectEntry);
const pair = createPKCE();
assert.equal((await Effect.runPromise(pair)).codeChallengeMethod, 'S256');
const { HeimdallError: PromiseError, auditEventDigest } = await import(rootEntry);
assert.equal(HeimdallError, PromiseError);
if (!local) {
  const from = createRequire(effectEntry);
  const host = createRequire(import.meta.url);
  for (const id of ['effect', 'effect/Effect', 'effect/Context']) {
    assert.equal(realpathSync(from.resolve(id)), realpathSync(host.resolve(id)));
  }
}
const failure = await Effect.runPromise(Effect.scoped(
  makeHeimdall('{}', '{}', {}).pipe(Effect.catch((error) => Effect.succeed(error))),
));
assert(failure instanceof HeimdallError);
assert.equal(failure.code, 'invalid_argument');

const { base, identity, model, oidc, token } = fixtures;
const config = { ...base.config, issuer: token.issuer, audience: token.audience };
const metadata = JSON.parse(JSON.stringify(oidc.metadata).replaceAll(oidc.issuer, token.issuer));
const order = [];
Date.now = () => token.now;
globalThis.fetch = async (input) => {
  const url = String(input);
  if (url.endsWith('openid-configuration')) return Response.json(metadata);
  if (url === metadata.jwks_uri) return Response.json(token.jwks);
  if (url === metadata.introspection_endpoint) return Response.json(identity.introspection);
  if (url.includes('/v2/users/')) return Response.json(identity.user);
  if (url.includes('/authorization-models/'))
    return Response.json({ authorization_model: { ...model, id: config.openfga.modelId } });
  if (url.endsWith('/check')) {
    order.push('provider decision');
    return Response.json({ allowed: true });
  }
  return new Response(null, { status: 404 });
};
const options = {
  policyVersion: 'p1',
  credentials: { clientSecret: async () => 'fixture', openfgaKey: async () => 'fixture' },
  storage: {
    productId: config.productId, environment: config.environment,
    ready: async () => { order.push('ready'); },
    identity: { check: async () => false, invalidate: async () => {} },
    appendAudit: async (event) => {
      order.push(event.outcome);
      const { productId, environment, eventId, recordedAt } = event;
      return { productId, environment, eventId, recordedAt, payloadDigest: auditEventDigest(event) };
    },
  },
};
const layer = Heimdall.layer(JSON.stringify(config), JSON.stringify(base.manifest), options);
const program = Effect.gen(function* () {
  const runtime = yield* Heimdall;
  assert.equal(runtime.onboarding, undefined);
  assert.equal(runtime.oauth, undefined);
  const principal = yield* runtime.tokens.verify(token.vectors.find(({ name }) => name === 'valid').token);
  const workspace = yield* runtime.tenant('acme');
  assert.equal(workspace.memberships, undefined);
  yield* workspace.require(principal, 'invoice.approve');
  return principal.subject;
}).pipe(Effect.provide(layer));
assert.deepEqual(order, []);
assert.equal(await Effect.runPromise(program), token.subject);
assert.deepEqual(order, ['ready', 'succeeded', 'requested', 'provider decision', 'allow']);
`,
  );
  if (checkWorkspace)
    run(
      process.execPath,
      [join(consumer, "probe.mjs"), join(root, "sdk/typescript/dist")],
      consumer,
    );
  run(process.execPath, [join(consumer, "probe.mjs")], consumer);
  return installed.version;
}
