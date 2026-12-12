import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { login, openPair, secret } from "./lab.mjs";
import { machineCredentials } from "../issuer/machines.mjs";

export const read = { permission: "invoice.read" };
export const removeInvoice = { permission: "invoice.delete" };
export const approve = { permission: "invoice.approve" };
export const invoice = (id) => ({ permission: "read", resourceType: "invoice", resourceId: id });
export const human = (lab, user) => ({ kind: "human", issuer: lab.stack.issuer, subject: user.id });
export const agent = (lab, entry) => ({
  kind: "agent",
  issuer: lab.stack.issuer,
  subject: entry.agentSubject,
});
const primary = "trusted-runner";
const limited = "indexer";
const modes = ["independent", "delegated", "instructed"];
const administration = [
  "workspace.create",
  "membership.add_member",
  "membership.assign_roles",
  "membership.remove_member",
  "membership.list",
  "roles.list",
  "agents.register",
  "agents.add_credential",
  "agents.rotate_credential",
  "agents.revoke_credential",
  "agents.disable",
  "agents.status",
  "agents.retry_cleanup",
  "sessions.revoke",
  "sessions.revoke_by_client",
];
export function authorityOptions(lab) {
  const rules = [read, approve, removeInvoice, { permission: "read", resourceType: "invoice" }].map(
    (target) => ({
      ...target,
      delegateWith: "members.manage",
      requestWith: "members.manage",
    }),
  );
  return {
    ...lab.options,
    authority: {
      delegation: { maxDepth: 3, maxLifetimeMs: 600_000 },
      organizationId: lab.f.organizationId,
      trustDomain: "workloads.example",
      clients: [
        ...lab.options.clients.map(({ clientId }) => ({
          clientId,
          principals: ["human"],
          modes,
          administration,
          allGranted: true,
          permissions: rules,
        })),
        { clientId: primary, principals: ["agent"], modes, permissions: rules },
        { clientId: limited, principals: ["agent"], modes, permissions: [read] },
      ],
    },
  };
}
export async function pairLab(lab, pair, run, configured = authorityOptions(lab)) {
  return openPair(
    lab,
    pair,
    async (left, right) => {
      const host = { proofs: {}, tasks: {}, resources: {} };
      const sessions = new Map();
      const secrets = new Set();
      const wrap = (p) => ({
        language: p.language,
        pid: p.pid,
        async call(op, fields = {}, expected, settings) {
          const policy = { ...host, ...settings };
          const actor = fields.actor;
          const login = op === "authenticate" || op === "task.authenticate";
          const current = sessions.get(actor);
          // A principal belongs to a single application request. An explicit
          // reuse case also checks a cutoff inside an already-open request.
          if (!login && current && !settings?.reuse)
            await p.call(current.op, current.fields, undefined, policy);
          const outcome = await p.call(op, fields, expected, policy);
          if (fields.assertion) secrets.add(fields.assertion);
          if (outcome?.handle) secrets.add(outcome.handle);
          if (fields.credential?.handle) secrets.add(fields.credential.handle);
          if (login && outcome) sessions.set(actor, { op, fields });
          return outcome;
        },
      });
      const a = wrap(left),
        b = wrap(right);
      const { credential } = await login(lab, a, b);
      await a.call("authenticate", { actor: "operator", credential });
      async function create() {
        const w = await a.call("create", {
          actor: "operator",
          name: "Lab " + randomUUID().slice(0, 8),
          key: randomUUID(),
        });
        assert.equal(w.status, "active");
        return w.workspaceId;
      }
      const workspace = await create();
      const { machine, addKey, signedAssertion } = machineCredentials(lab.f, lab.stack.issuer);
      const proof = (assignment) => {
        const token = secret();
        host.proofs[token] = assignment;
        return token;
      };
      const approveTask = (assignment, targets, expiresAt) => {
        host.tasks[assignment.executionId] = { targets, expiresAt };
        return proof(assignment);
      };
      const user = async (name, roles) => {
        const person = lab.users[name];
        const result = await login(lab, a, b, { actor: name, user: person });
        await a.call("authenticate", { actor: name, credential: result.credential });
        if (roles) await member("add", person.id, roles);
        return result.credential;
      };
      async function member(op, target, roles) {
        const result = await a.call(op, {
          actor: "operator",
          workspace,
          target,
          roles,
          key: randomUUID(),
        });
        assert.equal(result.status, "confirmed");
        return result;
      }
      const control = (p, op, input, expected, actor = "operator") =>
        p.call("agent." + op, { actor, input }, expected);
      const register = async () => {
        const input = { operationId: randomUUID() };
        const status = await control(a, "register", input);
        assert.equal(status.status, "confirmed");
        assert.match(status.agentSubject, /^heimdall_agent_[0-9a-f]{32}$/);
        assert.equal((await control(b, "status", input)).agentSubject, status.agentSubject);
        return status;
      };
      const key = async () => {
        const providerSubject = await machine("actor-" + randomUUID());
        return addKey(providerSubject);
      };
      async function attach(
        entry,
        {
          clientId = primary,
          peer,
          previousId,
          expected,
          slotKey,
          workloadId = randomUUID(),
          p = b,
        } = {},
      ) {
        const signing = slotKey ?? (await key());
        const registration = {
          clientId,
          audience: lab.f.project,
          workloadId,
          ...(peer ? { spiffeId: peer.spiffeId, svid: peer } : {}),
        };
        const input = {
          operationId: randomUUID(),
          agentSubject: entry.agentSubject,
          providerSubject: signing.subject,
          keyId: signing.keyId,
          workloadEvidence: proof(registration),
          previousId,
        };
        const status = await control(
          p,
          previousId ? "rotateCredential" : "addCredential",
          input,
          expected,
        );
        if (expected) return { input, signing };
        assert.equal(status.status, "confirmed");
        assert(status.credentialId);
        return {
          signing,
          registration,
          credentialId: status.credentialId,
          actor: agent(lab, entry),
          input,
        };
      }
      async function issue(
        slot,
        {
          mode = "independent",
          authorityReference,
          targets = [read],
          until = Date.now() + 120_000,
          context = workspace,
          settings = {},
          error,
        } = {},
      ) {
        const senderBinding = slot.registration.svid?.senderBinding ?? secret();
        const assignment = {
          ...slot.registration,
          credentialId: slot.credentialId,
          workspaceId: context,
          executionId: randomUUID(),
          senderBinding,
          mode,
          authorityReference,
          expiresAt: Date.now() + 300_000,
          ...settings,
        };
        const workloadEvidence = approveTask(assignment, targets, until);
        const begin = await control(a, "begin", { workloadEvidence }, error);
        if (error) return;
        assert.equal(begin.issuer, lab.stack.issuer);
        const assertion = signedAssertion(slot.signing, { jti: begin.assertionId });
        const issued = await control(b, "issue", { flow: begin.flow, assertion, workloadEvidence });
        assert.equal(issued.handle.length, 43);
        return { kind: "agent", handle: issued.handle, workloadEvidence };
      }
      function humanExecution(
        name,
        session,
        {
          mode = "independent",
          authorityReference,
          targets = [read],
          until = Date.now() + 120_000,
        } = {},
      ) {
        const assignment = {
          actor: human(lab, lab.users[name]),
          clientId: session.clientId,
          audience: lab.f.project,
          workloadId: randomUUID(),
          workspaceId: workspace,
          executionId: randomUUID(),
          mode,
          authorityReference,
          senderBinding: secret(),
          expiresAt: Date.now() + 300_000,
        };
        return {
          kind: "human",
          session,
          workloadEvidence: approveTask(assignment, targets, until),
        };
      }
      const bind = (execution, expected, operationId = randomUUID(), p = a) =>
        p.call("task.bind", { execution, input: { operationId } }, expected);
      const auth = (execution, actor, expected, p = b) =>
        p.call("task.authenticate", { execution, actor }, expected);
      async function can(
        actor,
        target,
        allowed,
        { p = b, context = workspace, error, settings } = {},
      ) {
        const result = await p.call(
          target.resourceId ? "task.can" : "can",
          { actor, permission: target.permission, workspace: context, target: target.resourceId },
          error,
          error ? { ...settings, reuse: true } : settings,
        );
        if (!error) assert.equal(result.allowed, allowed, "Unexpected task permission");
      }
      const handoff = (op, actor, input, expected, p = a) =>
        p.call("task." + op, { workspace, actor, input }, expected);
      const grant = (recipient, params = {}) => ({
        operationId: randomUUID(),
        grantId: randomUUID(),
        targets: [read],
        allowRedelegation: false,
        expiresAt: Date.now() + 180_000,
        recipient,
        ...params,
      });
      return run({
        secrets,
        lab,
        a,
        b,
        host,
        workspace,
        create,
        credential,
        member,
        user,
        control,
        register,
        key,
        addKey,
        attach,
        issue,
        humanExecution,
        bind,
        auth,
        can,
        handoff,
        grant,
      });
    },
    configured,
  );
}
