import { createHash } from "node:crypto";
import { HeimdallError } from "../errors.js";

export const identifier = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_-]{1,128}(?![\s\S])/.test(value);
export const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
export const logicalSubject = (value: unknown): value is string =>
  typeof value === "string" && /^heimdall_agent_[0-9a-f]{32}(?![\s\S])/.test(value);

const unauthorized = () => new HeimdallError("unauthenticated");

function decode(part: string): Record<string, unknown> {
  const bytes = Buffer.from(part, "base64url");
  if (bytes.toString("base64url") !== part) throw unauthorized();
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  const value: unknown = JSON.parse(text);
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw unauthorized();

  // JSON.parse establishes grammar. Inspect the original field names before
  // accepting a decoded object so duplicate claims cannot select a binding.
  const names = new Set<string>();
  let name = "";
  for (const [token] of text.matchAll(
    /"(?:[^"\\]|\\[\s\S])*"|[{}:]|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g,
  )) {
    if (token === ":") {
      if (names.has(name)) throw unauthorized();
      names.add(name);
    } else if (token.startsWith('"')) {
      name = JSON.parse(token) as string;
      if (!name.isWellFormed()) throw unauthorized();
    } else if (token !== "{" && token !== "}" && !Number.isSafeInteger(Number(token))) {
      throw unauthorized();
    } else if (token !== "{" && token !== "}" && String(Number(token)) !== token) {
      throw unauthorized();
    }
  }
  return value as Record<string, unknown>;
}

// Select the exact assertion to exchange. Only ZITADEL verifies its signature,
// using the uniquely registered key selected by these protected claims.
export function readAssertion(assertion: string, issuer: string, assertionId: string, now: number) {
  try {
    if (
      typeof assertion !== "string" ||
      assertion.length > 16384 ||
      !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(?![\s\S])/.test(assertion)
    )
      throw unauthorized();
    const [protectedHeader, payload, signature] = assertion.split(".") as [string, string, string];
    if (Buffer.from(signature, "base64url").toString("base64url") !== signature)
      throw unauthorized();
    const header = decode(protectedHeader);
    const claims = decode(payload);
    if (
      header.alg !== "RS256" ||
      !identifier(header.kid) ||
      (header.typ !== undefined && header.typ !== "JWT") ||
      Object.keys(header).some((name) => !["alg", "kid", "typ"].includes(name))
    )
      throw unauthorized();
    if (
      Object.keys(claims).some(
        (name) => !["iss", "sub", "aud", "iat", "exp", "jti", "nbf"].includes(name),
      )
    )
      throw unauthorized();
    const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    const nowSeconds = Math.floor(now / 1000);
    if (
      !identifier(claims.sub) ||
      claims.iss !== claims.sub ||
      audience.length !== 1 ||
      audience[0] !== issuer ||
      claims.jti !== assertionId ||
      !/^[0-9a-f]{64}(?![\s\S])/.test(assertionId) ||
      typeof claims.iat !== "number" ||
      typeof claims.exp !== "number" ||
      !Number.isSafeInteger(claims.iat) ||
      !Number.isSafeInteger(claims.exp) ||
      claims.iat < nowSeconds - 60 ||
      claims.iat > nowSeconds ||
      claims.exp <= nowSeconds ||
      claims.exp > claims.iat + 60 ||
      (claims.nbf !== undefined &&
        (typeof claims.nbf !== "number" ||
          !Number.isSafeInteger(claims.nbf) ||
          claims.nbf < 0 ||
          claims.nbf > nowSeconds))
    )
      throw unauthorized();
    return { subject: claims.sub, keyId: header.kid, proofId: sha256(assertion) };
  } catch {
    throw unauthorized();
  }
}
