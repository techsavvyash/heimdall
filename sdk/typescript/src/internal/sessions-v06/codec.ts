import { createHash } from "node:crypto";
import type { BindingScope } from "../binding.js";
import { readEnterpriseEvidence } from "../enterprise-evidence.js";
import type { EnterpriseEvidence } from "../enterprise-evidence.js";
import type { RecordCipher } from "../envelopes.js";
import { encodeIdentity } from "../identity-encoding.js";
import { denied, invalid, millis, unavailable } from "./policy.js";
import type { Deployment, ProviderTokens } from "./types.js";

export const sha256 = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");
export const familyId = (v: unknown): v is string =>
  typeof v === "string" && v.length === 32 && !/[^0-9a-f]/.test(v);

export function subjectPrincipal(scope: Deployment, subject: string) {
  if (typeof subject !== "string" || subject.includes("\0")) throw invalid();
  return encodeIdentity(scope.issuer, subject);
}

export function deviceLabel(label?: string): string | undefined {
  if (label === undefined || label === "") return;
  if (
    typeof label !== "string" ||
    !label.isWellFormed() ||
    Buffer.byteLength(label) > 256 ||
    [...label].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
  )
    throw invalid();
  return label;
}

function token(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 16384 &&
    !/[^\x21-\x7e]/.test(value)
  );
}

export function tokens(value: ProviderTokens): ProviderTokens {
  if (
    !value ||
    !token(value.accessToken) ||
    (value.refreshToken !== undefined && !token(value.refreshToken))
  )
    throw denied();
  return { accessToken: value.accessToken, refreshToken: value.refreshToken };
}

export function enterprise(
  scope: BindingScope,
  subject: string,
  workspaceId: string | undefined,
  value: EnterpriseEvidence | undefined,
): EnterpriseEvidence | undefined {
  if (value === undefined) return;
  const checked = readEnterpriseEvidence({ ...value, schemaVersion: 1 });
  if (
    checked.productId !== scope.productId ||
    checked.environment !== scope.environment ||
    checked.issuer !== scope.issuer ||
    checked.subject !== subject ||
    checked.clientId !== scope.clientId ||
    checked.tenantId !== workspaceId ||
    !millis(checked.authTime) ||
    checked.verifiedAt > Date.now() ||
    checked.authTime !== Math.floor(checked.verifiedAt / 1000) * 1000
  )
    throw denied();
  return checked;
}

type StoredTokens = ProviderTokens & {
  providerSessionId?: string | undefined;
  providerVerifiedAt?: number | undefined;
  providerSubject: string;
  enterpriseEvidence?: EnterpriseEvidence | undefined;
};
function encryptionScope(scope: Deployment, domain: string, ...parts: (string | number)[]) {
  return {
    productId: scope.productId,
    environment: scope.environment,
    kind: "session" as const,
    recordKey: sha256(JSON.stringify([domain, scope.issuer, scope.audience, ...parts])),
  };
}

function familyScope(scope: BindingScope, id: string, revision: number) {
  return encryptionScope(scope, "heimdall.session-tokens.v1", scope.clientId, id, revision);
}

export function sealTokens(
  cipher: RecordCipher,
  scope: BindingScope,
  id: string,
  revision: number,
  value: StoredTokens,
) {
  if (!familyId(id) || !millis(revision)) throw unavailable();
  return cipher.seal(
    familyScope(scope, id, revision),
    Buffer.from(JSON.stringify({ schemaVersion: 1, ...value })),
  );
}

export function openTokens(
  cipher: RecordCipher,
  scope: BindingScope,
  id: string,
  revision: number,
  envelope: unknown,
): StoredTokens {
  if (typeof envelope !== "string") throw unavailable();
  try {
    const plain = cipher.open(familyScope(scope, id, revision), envelope);
    const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(plain));
    if (value.schemaVersion !== 1 || typeof value.providerSubject !== "string") throw unavailable();
    subjectPrincipal(scope, value.providerSubject);
    return {
      ...tokens(value),
      providerSubject: value.providerSubject,
      providerSessionId: value.providerSessionId,
      providerVerifiedAt: value.providerVerifiedAt,
      enterpriseEvidence:
        value.enterpriseEvidence === undefined
          ? undefined
          : readEnterpriseEvidence(value.enterpriseEvidence),
    };
  } catch {
    // A missing key, invalid stored payload or tamper cannot become an allow.
    throw unavailable();
  }
}

export function makeCursor(
  cipher: RecordCipher,
  scope: Deployment,
  actor: string,
  subject: string,
  at: number,
  id: string,
) {
  return cipher.seal(
    encryptionScope(scope, "heimdall.session-page.v1", actor, subject),
    Buffer.from(JSON.stringify({ at, id, until: Date.now() + 300000 })),
  );
}

export function readCursor(
  cipher: RecordCipher,
  scope: Deployment,
  actor: string,
  subject: string,
  cursor?: string,
) {
  if (cursor === undefined || cursor === "") return { at: 0, id: "" };
  if (typeof cursor !== "string") throw invalid();
  try {
    const data = cipher.open(
      encryptionScope(scope, "heimdall.session-page.v1", actor, subject),
      cursor,
    );
    const decoded = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data));
    if (
      !millis(decoded.at) ||
      !familyId(decoded.id) ||
      !millis(decoded.until) ||
      decoded.until <= Date.now()
    )
      throw invalid();
    return { at: decoded.at as number, id: decoded.id };
  } catch {
    throw invalid();
  }
}
