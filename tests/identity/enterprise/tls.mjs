import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

export async function withEnterpriseTLS(run) {
  const work = await mkdtemp(join(tmpdir(), "heimdall-enterprise-tls-"));
  const ca = join(work, "ca.pem");
  const caKey = join(work, "ca.key");
  const certificate = join(work, "server.pem");
  const privateKey = join(work, "server.key");
  const csr = join(work, "server.csr");
  const ext = join(work, "tls.cnf");
  try {
    await writeFile(
      ext,
      [
        "[req]",
        "distinguished_name = subject",
        "[subject]",
        "[root]",
        "basicConstraints = critical,CA:true,pathlen:0",
        "keyUsage = critical,keyCertSign,cRLSign",
        "[server]",
        "basicConstraints = critical,CA:false",
        "keyUsage = critical,digitalSignature,keyEncipherment",
        "extendedKeyUsage = serverAuth",
        "subjectAltName = DNS:host.docker.internal,IP:127.0.0.1,IP:127.0.0.2",
        "",
      ].join("\n"),
      { mode: 0o600 },
    );
    const openssl = (args) => exec("openssl", args, { timeout: 15_000, cwd: work });
    await openssl([
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "2",
      "-sha256",
      "-subj",
      "/CN=Heimdall Disposable Fixture CA",
      "-config",
      ext,
      "-extensions",
      "root",
      "-out",
      ca,
      "-keyout",
      caKey,
    ]);
    await openssl([
      "req",
      "-new",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-sha256",
      "-subj",
      "/CN=host.docker.internal",
      "-config",
      ext,
      "-out",
      csr,
      "-keyout",
      privateKey,
    ]);
    await openssl([
      "x509",
      "-req",
      "-in",
      csr,
      "-CA",
      ca,
      "-CAkey",
      caKey,
      "-CAcreateserial",
      "-days",
      "2",
      "-sha256",
      "-extfile",
      ext,
      "-extensions",
      "server",
      "-out",
      certificate,
    ]);
    await rm(caKey);
    return await run({ ca, caBytes: await readFile(ca), certificate, privateKey });
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

export function trustedFixtureFetch(origin, ca) {
  return async (target, init = {}) => {
    const url = new URL(target, origin);
    assert(
      url.origin === origin && !url.username && !url.password,
      "Fixture request left its HTTPS origin",
    );
    if (url.protocol !== "https:" || !ca) return fetch(url, init);
    const headers = new Headers(init.headers);
    const body = init.body?.toString();
    if (body !== undefined) {
      if (init.body instanceof URLSearchParams && !headers.has("content-type"))
        headers.set("content-type", "application/x-www-form-urlencoded");
      headers.set("content-length", String(Buffer.byteLength(body)));
    }
    return new Promise((resolve, reject) => {
      const call = request(
        url,
        {
          ca,
          headers: Object.fromEntries(headers),
          method: init.method ?? "GET",
          signal: init.signal,
        },
        (response) => {
          const resultHeaders = new Headers();
          for (let i = 0; i < response.rawHeaders.length; i += 2) {
            resultHeaders.append(response.rawHeaders[i], response.rawHeaders[i + 1]);
          }
          if (
            init.redirect === "error" &&
            response.statusCode >= 300 &&
            response.statusCode < 400
          ) {
            response.resume();
            reject(new Error("Unexpected fixture HTTPS redirect"));
            return;
          }
          const chunks = [];
          let size = 0;
          response.on("data", (chunk) => {
            size += chunk.length;
            if (size > 1024 * 1024)
              response.destroy(new Error("Fixture HTTPS response exceeded its limit"));
            else chunks.push(chunk);
          });
          response.once("error", reject);
          response.once("end", () => {
            const status = response.statusCode ?? 502;
            resolve(
              new Response([204, 205, 304].includes(status) ? null : Buffer.concat(chunks), {
                status,
                headers: resultHeaders,
              }),
            );
          });
        },
      );
      call.once("error", reject);
      call.end(body);
    });
  };
}
