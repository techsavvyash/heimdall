import { freshSecret, pkce, unavailable } from "./transport.js";

export type PKCE = {
  readonly verifier: string;
  readonly codeChallenge: string;
  readonly codeChallengeMethod: "S256";
};

/**
 * Creates a fresh pair for native or CLI sign-in. Supply the challenge to begin
 * and keep the verifier private until submitting it with the callback.
 */
export function createPKCE(): PKCE {
  try {
    const verifier = freshSecret();
    return Object.freeze({ verifier, codeChallenge: pkce(verifier), codeChallengeMethod: "S256" });
  } catch {
    throw unavailable();
  }
}
