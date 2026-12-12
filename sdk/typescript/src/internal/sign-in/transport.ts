import { createHash, randomBytes } from "node:crypto";
import { validateEndpoint, validClientId } from "../endpoints.js";
import { HeimdallError } from "../errors.js";
import type { ClientRegistration } from "./types.js";

export const invalid = () => new HeimdallError("invalid_argument");
export const refused = () => new HeimdallError("unauthenticated");
export const unavailable = () => new HeimdallError("unavailable");
export const ascii = (value: unknown, max: number): value is string =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= max &&
  !/[^\x21-\x7e]/.test(value);
export const text = (value: unknown, max: number): value is string =>
  typeof value === "string" &&
  value.length > 0 &&
  value.isWellFormed() &&
  !value.includes("\0") &&
  Buffer.byteLength(value) <= max;
export const freshSecret = () => randomBytes(32).toString("base64url");
export function secretBytes(value: unknown) {
  if (typeof value !== "string" || value.length !== 43 || /[^A-Za-z0-9_-]/.test(value)) return;
  const bytes = Buffer.from(value, "base64url");
  if (bytes.length === 32 && bytes.toString("base64url") === value) return bytes;
}
export const pkce = (value: string) =>
  createHash("sha256").update(value, "ascii").digest("base64url");
export const isVerifier = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length >= 43 &&
  value.length <= 128 &&
  !/[^A-Za-z0-9_.~-]/.test(value);

export function checkRegistration(client: ClientRegistration, allowLoopbackWeb: boolean) {
  if (
    !client ||
    !validClientId(client.clientId) ||
    !["browser", "native", "cli"].includes(client.profile) ||
    !ascii(client.redirectUri, 2048) ||
    (client.profile === "browser"
      ? !ascii(client.clientSecret, 4096)
      : client.clientSecret !== undefined)
  )
    throw invalid();
  const uri = client.redirectUri;
  const local =
    uri.startsWith("http://127.0.0.1:") && /^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\//.test(uri);
  if (uri.startsWith("https://") || (local && (client.profile !== "browser" || allowLoopbackWeb))) {
    validateEndpoint(uri, local ? "loopback" : "production");
    return;
  }
  if (
    client.profile === "native" &&
    /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+:\/[A-Za-z0-9_/-]+(?![\s\S])/.test(uri) &&
    !uri.includes("//")
  )
    return;
  throw invalid();
}

export function callback(url: unknown, redirect: string, state: string, issuer: string) {
  if (!ascii(url, 16384) || url.includes("#") || /;|%(?![\da-f]{2})/i.test(url)) throw refused();
  const i = url.indexOf("?");
  if (i < 0 || url.slice(0, i) !== redirect) throw refused();
  const values = new URLSearchParams(url.slice(i + 1));
  const reportedIssuer = values.getAll("iss");
  if (
    one(values, "state") !== state ||
    values.has("error") ||
    reportedIssuer.length > 1 ||
    (reportedIssuer.length === 1 && reportedIssuer[0] !== issuer)
  )
    throw refused();
  return values;
}

export function one(values: URLSearchParams, key: string): string | undefined {
  const entries = values.getAll(key);
  return entries.length === 1 ? entries[0] : undefined;
}
