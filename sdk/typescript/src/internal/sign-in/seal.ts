import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { Intent, FlowKey, Method, ProviderSession, Step, StoredStep } from "./types.js";
import { ascii, unavailable } from "./transport.js";

export type FlowState = {
  version: 1;
  workspaceId?: string;
  intent: Intent;
  method: Method;
  invitationRef?: string;
  policyStamp: string;
  flow: string;
  state: string;
  challenge: string;
  verifier?: string;
  authRequestId?: string;
  intentId?: string;
  authorizationUrl?: string;
  subject?: string;
  session?: ProviderSession;
  upstreamSubject?: string;
  codeDigest?: string;
};

function aad(key: FlowKey, step: Step, expiresAt: number) {
  const { productId, environment, issuer, clientId, audience } = key.scope;
  return JSON.stringify([
    1,
    productId,
    environment,
    issuer,
    clientId,
    audience,
    key.refDigest,
    key.browserDigest,
    step,
    expiresAt,
  ]);
}

export function seal(
  key: Buffer,
  ref: FlowKey,
  step: Step,
  expiresAt: number,
  value: FlowState,
): StoredStep {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.from(aad(ref, step, expiresAt)));
  const data = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
  return {
    step,
    expiresAt,
    sealed: Buffer.concat([nonce, data, cipher.getAuthTag()]).toString("base64url"),
  };
}

export function unseal(key: Buffer, ref: FlowKey, record: StoredStep): FlowState {
  try {
    const { step, expiresAt, sealed } = record;
    if (!ascii(sealed, 32768)) throw unavailable();
    const data = Buffer.from(sealed, "base64url");
    if (data.length < 29 || data.toString("base64url") !== sealed) throw unavailable();
    const cipher = createDecipheriv("aes-256-gcm", key, data.subarray(0, 12));
    cipher.setAAD(Buffer.from(aad(ref, step, expiresAt)));
    cipher.setAuthTag(data.subarray(-16));
    const plain = Buffer.concat([cipher.update(data.subarray(12, -16)), cipher.final()]);
    const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(plain)) as FlowState;
    if (!value || value.version !== 1) throw unavailable();
    return value;
  } catch {
    throw unavailable();
  }
}
