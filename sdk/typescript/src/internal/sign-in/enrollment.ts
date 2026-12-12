import { createHash } from "node:crypto";
import { checkCancellation, HeimdallError } from "../errors.js";
import type {
  Admission,
  Dependencies,
  Enrollment,
  ObservedAccess,
  PolicyScope,
  SignInPolicy,
} from "./types.js";

export const digest = (value: string | Uint8Array) =>
  createHash("sha256").update(value).digest("hex");
export const id = (value: unknown, max = 128): value is string =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= max &&
  !/[^A-Za-z0-9_-]/.test(value);
export const timestamp = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const domainName = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length <= 253 &&
  value.includes(".") &&
  value.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?![\s\S])/.test(label));
const role = (value: unknown): value is string =>
  typeof value === "string" && value !== "owner" && /^[a-z][a-z0-9_]{0,63}(?![\s\S])/.test(value);
const roles = (value: unknown): value is string[] =>
  Array.isArray(value) &&
  value.length > 0 &&
  value.length <= 128 &&
  value.every(role) &&
  new Set(value).size === value.length;
const only = (value: object, ...keys: string[]) =>
  Object.keys(value).every((key) => keys.includes(key));
const invalidPolicy = () => new HeimdallError("unavailable");
const deny = () => new HeimdallError("forbidden");

function normalizedEnrollment(value: Enrollment, workspaceId: string | undefined): Enrollment {
  if (!value || (value.kind !== "public" && !workspaceId)) throw invalidPolicy();
  switch (value.kind) {
    case "public":
      if (!only(value, "kind")) throw invalidPolicy();
      return { kind: value.kind };
    case "invitation-only":
      if (!only(value, "kind", "roles") || !roles(value.roles)) throw invalidPolicy();
      return { kind: value.kind, roles: [...value.roles].sort() };
    case "verified-domain":
      if (
        !only(value, "kind", "domains") ||
        !Array.isArray(value.domains) ||
        !value.domains.length ||
        value.domains.length > 128
      )
        throw invalidPolicy();
      const entries = value.domains.map((entry) => {
        if (
          !entry ||
          !domainName(entry.domain) ||
          !timestamp(entry.verifiedUntil) ||
          !role(entry.role) ||
          !id(entry.ruleId)
        )
          throw invalidPolicy();
        const { domain, verifiedUntil, role: startingRole, ruleId } = entry;
        return { domain, verifiedUntil, role: startingRole, ruleId };
      });
      if (
        new Set(entries.map((entry) => entry.domain)).size !== entries.length ||
        new Set(entries.map((entry) => entry.ruleId)).size !== entries.length
      )
        throw invalidPolicy();
      return { kind: value.kind, domains: entries.sort((a, b) => (a.domain < b.domain ? -1 : 1)) };
    case "scim-only":
      if (
        !only(value, "kind", "organizationId", "ruleId", "roles") ||
        !id(value.organizationId) ||
        !id(value.ruleId) ||
        !roles(value.roles)
      )
        throw invalidPolicy();
      return {
        kind: value.kind,
        organizationId: value.organizationId,
        ruleId: value.ruleId,
        roles: [...value.roles].sort(),
      };
    default:
      throw invalidPolicy();
  }
}

// The stamp compares the trusted configuration across steps even if its reader
// mistakenly reuses a revision for different settings.
export function normalizePolicy(value: SignInPolicy, workspaceId?: string) {
  if (
    !value ||
    !id(value.revision) ||
    !Array.isArray(value.methods) ||
    value.methods.length > 2 ||
    !value.methods.every((method) => method === "password" || method === "sso") ||
    new Set(value.methods).size !== value.methods.length ||
    [value.allowRegistration, value.allowRecovery].some(
      (flag) => flag !== undefined && typeof flag !== "boolean",
    ) ||
    (value.organizationId !== undefined && !id(value.organizationId))
  )
    throw invalidPolicy();
  const sso = value.sso;
  if (
    sso !== undefined &&
    (!workspaceId ||
      !sso ||
      !id(sso.organizationId) ||
      !id(sso.providerId) ||
      !id(sso.policyVersion) ||
      !timestamp(sso.maxAgeMs) ||
      (sso.protocol !== "saml" && sso.protocol !== "oidc") ||
      (value.organizationId !== undefined && value.organizationId !== sso.organizationId))
  )
    throw invalidPolicy();
  const enrollment = normalizedEnrollment(value.enrollment, workspaceId);
  if (
    enrollment.kind === "scim-only" &&
    [value.organizationId, sso?.organizationId].some(
      (organization) => organization !== undefined && organization !== enrollment.organizationId,
    )
  )
    throw invalidPolicy();
  const methods = [...(value.methods as SignInPolicy["methods"])].sort();
  const organizationId = value.organizationId ?? sso?.organizationId;
  const policy: SignInPolicy = {
    revision: value.revision,
    methods,
    allowRegistration: value.allowRegistration === true,
    allowRecovery: value.allowRecovery === true,
    ...(organizationId === undefined ? {} : { organizationId }),
    ...(sso === undefined
      ? {}
      : {
          sso: {
            organizationId: sso.organizationId,
            providerId: sso.providerId,
            policyVersion: sso.policyVersion,
            protocol: sso.protocol,
            maxAgeMs: sso.maxAgeMs,
          },
        }),
    enrollment,
  };
  const stamp = digest(
    JSON.stringify([
      policy.revision,
      methods,
      policy.allowRegistration,
      policy.allowRecovery,
      policy.organizationId ?? null,
      sso
        ? [sso.organizationId, sso.providerId, sso.policyVersion, sso.protocol, sso.maxAgeMs]
        : null,
      enrollment.kind,
      enrollment.kind === "public"
        ? null
        : enrollment.kind === "invitation-only"
          ? enrollment.roles
          : enrollment.kind === "scim-only"
            ? [enrollment.organizationId, enrollment.ruleId, enrollment.roles]
            : enrollment.domains.map((item) => [
                item.domain,
                item.verifiedUntil,
                item.role,
                item.ruleId,
              ]),
    ]),
  );
  return { policy, stamp };
}

export function emailDomain(value: unknown): string | undefined {
  if (typeof value !== "string" || Buffer.byteLength(value) > 254 || /[^\x21-\x7e]/.test(value))
    return;
  const at = value.indexOf("@");
  if (at <= 0 || at > 64 || at !== value.lastIndexOf("@")) return;
  const domain = value.slice(at + 1).toLowerCase();
  if (domainName(domain)) return domain;
}

export async function evaluateEnrollment(
  deps: Pick<Dependencies<unknown>, "verifyInvitation" | "readDirectory">,
  scope: PolicyScope,
  access: ObservedAccess,
  policy: SignInPolicy,
  invitationRef: string | undefined,
  now: () => number,
  signal: AbortSignal,
): Promise<Admission | undefined> {
  const enrollment = policy.enrollment;
  if (scope.intent !== "enroll" && enrollment.kind !== "scim-only") return;
  if (enrollment.kind === "public") {
    if (!emailDomain(access.verifiedEmail)) throw deny();
    return { kind: "public" };
  }
  const workspaceId = scope.workspaceId;
  if (!workspaceId) throw invalidPolicy();
  const { issuer, subject } = access;
  const key = (source: string) =>
    "enrollment:" +
    digest(
      [
        scope.productId,
        scope.environment,
        issuer,
        subject,
        workspaceId,
        enrollment.kind,
        source,
      ].join("\0"),
    );
  const result = { workspaceId, policyRevision: policy.revision };
  switch (enrollment.kind) {
    case "invitation-only": {
      if (!invitationRef) throw deny();
      if (!deps.verifyInvitation) throw invalidPolicy();
      const invite = await deps.verifyInvitation(scope, invitationRef, { issuer, subject }, signal);
      checkCancellation(signal);
      if (
        !invite ||
        !id(invite.invitationId) ||
        invite.workspaceId !== workspaceId ||
        invite.recipient?.issuer !== issuer ||
        invite.recipient.subject !== subject ||
        !timestamp(invite.expiresAt) ||
        invite.expiresAt <= now() ||
        !roles(invite.roles) ||
        invite.roles.some((r) => !enrollment.roles.includes(r))
      )
        throw deny();
      return {
        ...result,
        kind: enrollment.kind,
        invitationId: invite.invitationId,
        validUntil: invite.expiresAt,
        roles: [...invite.roles].sort(),
        idempotencyKey: key(invite.invitationId),
      };
    }
    case "verified-domain": {
      const match = enrollment.domains.find(
        (mapping) => mapping.domain === emailDomain(access.verifiedEmail),
      );
      if (!match || match.verifiedUntil <= now()) throw deny();
      return {
        ...result,
        kind: enrollment.kind,
        ruleId: match.ruleId,
        validUntil: match.verifiedUntil,
        roles: [match.role],
        idempotencyKey: key(match.ruleId),
      };
    }
    case "scim-only": {
      const { organizationId, ruleId, roles: mappedRoles } = enrollment;
      if (access.organizationId !== organizationId) throw deny();
      if (!deps.readDirectory) throw invalidPolicy();
      const directory = await deps.readDirectory(scope, organizationId, subject, signal);
      checkCancellation(signal);
      if (
        directory?.issuer !== issuer ||
        directory.organizationId !== organizationId ||
        directory.subject !== subject ||
        directory.state !== "active" ||
        typeof directory.externalId !== "string" ||
        !directory.externalId ||
        !directory.externalId.isWellFormed() ||
        Buffer.byteLength(directory.externalId) > 4096
      )
        throw deny();
      if (scope.intent !== "enroll") return;
      if (!id(directory.activationId)) throw deny();
      const externalIdDigest = digest(directory.externalId);
      return {
        ...result,
        kind: enrollment.kind,
        organizationId,
        ruleId,
        roles: mappedRoles,
        activationId: directory.activationId,
        externalIdDigest,
        idempotencyKey: key(
          [organizationId, ruleId, directory.activationId, externalIdDigest].join("\0"),
        ),
      };
    }
  }
}
