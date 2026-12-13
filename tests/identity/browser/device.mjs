import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { secret } from "../lab.mjs";

export const sha256 = (value) => createHash("sha256").update(value);
const validHandle = (handle) => typeof handle === "string" && /^[A-Za-z0-9_-]{43}$/.test(handle);

// Test device adapter. The fixture uses OS file permissions and checks the actual
// directory entries. Integrating mobile applications supply their OS keychain.
export async function deviceStorage(root, profiles) {
  const directory = join(root, "device");
  await mkdir(directory, { mode: 0o700, recursive: true });
  assert.equal(
    (await lstat(directory)).mode & 0o777,
    0o700,
    "Device directory is accessible to peers",
  );
  function location(profile) {
    assert(profiles.includes(profile), "Unknown device");
    return join(directory, profile);
  }
  return {
    async save(profile, handle) {
      assert(validHandle(handle), "Unexpected device credential shape");
      const path = location(profile);
      const temporary = path + "." + secret();
      try {
        await writeFile(temporary, handle, { mode: 0o600, flag: "wx" });
        await rename(temporary, path);
      } finally {
        await rm(temporary, { force: true });
      }
    },
    async read(profile) {
      const path = location(profile);
      const stat = await lstat(path);
      assert(
        stat.isFile() && (stat.mode & 0o777) === 0o600 && stat.size === 43,
        "Unsafe device credential file",
      );
      const handle = await readFile(path, "utf8");
      assert(validHandle(handle), "Device storage contained more than the opaque handle");
      return handle;
    },
    async remove(profile) {
      const path = location(profile);
      await rm(path);
      await assert.rejects(lstat(path), { code: "ENOENT" });
    },
  };
}

export function signInAttempt(client, intent, method) {
  // This closure belongs to the device process. The product screen receives
  // the opaque reference and safe challenge rendering fields.
  const verifier = client.profile !== "browser" && intent !== "recover" ? secret() : undefined;
  const binding = { clientId: client.clientId, browserBinding: secret() };
  const input = {
    ...binding,
    intent,
    method,
    ...(verifier ? { codeChallenge: sha256(verifier).digest("base64url") } : {}),
  };
  return {
    binding,
    input,
    async assertPrivate(screen, lab) {
      for (const value of [
        verifier,
        binding.browserBinding,
        lab.stack.loginToken,
        lab.options.clientSecret,
      ]) {
        if (value) await screen.assertPrivate(value);
      }
    },
    finish({ progress, callback }, changes = {}) {
      return {
        input: {
          ...binding,
          ref: progress.ref,
          callbackUrl: callback,
          step: "callback",
          ...(verifier ? { verifier } : {}),
          ...changes,
        },
      };
    },
  };
}
