import { HeimdallError } from "./errors.js";

// RFC 6749 §3.3. Scope names are case-sensitive and contain no whitespace.
const token = /^[\x21\x23-\x5b\x5d-\x7e]{1,512}(?![\s\S])/;
const reserved = new Set([
  "openid",
  "email",
  "profile",
  "address",
  "phone",
  "offline_access",
  "groups",
  "roles",
]);
export function applicationScope(value: string): boolean {
  return (
    typeof value === "string" &&
    token.test(value) &&
    !reserved.has(value.toLowerCase()) &&
    !value.toLowerCase().startsWith("urn:zitadel:")
  );
}

// Only an authenticated introspection response for the same access token may
// supply evidence. The original request and ID token are deliberately unused.
export function grantedScopes(value: unknown): readonly string[] {
  if (value === undefined || value === "") return Object.freeze([]);
  if (typeof value === "string" && value.length <= 8192) {
    const names = value.split(" ");
    if (names.length <= 256 && names.every((v) => token.test(v)))
      return Object.freeze([...new Set(names)].sort());
  }
  throw new HeimdallError("unavailable");
}
