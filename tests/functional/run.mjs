// A real browser, the two reference backends and disposable dependencies.
// Never inherit live service credentials or disable TLS verification.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes, X509Certificate, createHash } from "node:crypto";
import { once } from "node:events";
import { writeFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { getLoopbackPort, withIssuer } from "../issuer/stack.mjs";

const pins = JSON.parse(
  readFileSync(new URL("../../deploy/verification/versions.json", import.meta.url)),
);
const dir = mkdtempSync(join(tmpdir(), "heimdall-browser-"));
const cert = join(dir, "cert.pem");
const key = join(dir, "key.pem");
const proxies = [];
const docker = (...args) => execFileSync("docker", args, { encoding: "utf8" }).trim();

function certificate() {
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=localhost",
      "-addext",
      "subjectAltName=DNS:localhost,IP:127.0.0.1,DNS:ledger.example.invalid,DNS:support.example.invalid",
      "-keyout",
      key,
      "-out",
      cert,
    ],
    { stdio: "ignore" },
  );
  const publicKey = new X509Certificate(readFileSync(cert)).publicKey;
  return createHash("sha256")
    .update(publicKey.export({ type: "spki", format: "der" }))
    .digest("base64");
}

async function proxy(resolve) {
  const server = createServer({ cert: readFileSync(cert), key: readFileSync(key) }, (req, res) => {
    const upstream = resolve(req.headers.host);
    if (!upstream || !req.url.startsWith("/") || req.url.startsWith("//")) {
      res.writeHead(400).end();
      return;
    }
    const relay = request(
      upstream + req.url,
      {
        method: req.method,
        headers: {
          ...req.headers,
          "x-forwarded-proto": "https",
          "x-forwarded-host": req.headers.host,
        },
        signal: AbortSignal.timeout(20000),
      },
      (response) => {
        res.writeHead(response.statusCode, response.headers);
        response.on("error", () => res.destroy());
        response.pipe(res);
      },
    );
    relay.on("error", () => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    req.pipe(relay);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  proxies.push(server);
  return server.address().port;
}

async function ready(url) {
  for (let attempt = 0; attempt < 80; ++attempt) {
    const res = await fetch(url, { signal: AbortSignal.timeout(2000), redirect: "error" }).catch(
      () => null,
    );
    await res?.body?.cancel();
    if (res?.ok) return;
    await delay(250);
  }
  throw new Error("Disposable OpenFGA failed to start");
}

// macOS Go uses the Keychain even with SSL_CERT_FILE set. Supply a private
// test pool only to this run's binaries. Nothing is installed on the host.
function darwinTestRoots() {
  if (process.platform !== "darwin") return {};
  const overlay = join(dir, "roots.json");
  const source = join(dir, "roots.go");
  writeFileSync(
    source,
    `package contract
import ("crypto/x509"; "os")
func init() {
 roots := x509.NewCertPool()
 pem, err := os.ReadFile(os.Getenv("SSL_CERT_FILE"))
 if err != nil || !roots.AppendCertsFromPEM(pem) { panic("missing local test CA") }
 x509.SetFallbackRoots(roots)
}
`,
  );
  writeFileSync(
    overlay,
    JSON.stringify({
      Replace: { [join(process.cwd(), "sdk/go/internal/contract/functional_roots.go")]: source },
    }),
  );
  return { GOFLAGS: "-overlay=" + overlay, GODEBUG: "x509usefallbackroots=1" };
}

async function run() {
  const pin = certificate();
  let issuerOrigin;
  const issuerPort = await proxy((host) =>
    host === "localhost:" + issuerPort ? issuerOrigin : null,
  );
  const secret = randomBytes(32).toString("hex");
  const container = execFileSync(
    "docker",
    [
      "run",
      "--rm",
      "-d",
      "-p",
      "127.0.0.1::8080",
      "-e",
      "OPENFGA_AUTHN_PRESHARED_KEYS",
      pins.openfga.image,
      "run",
      "--datastore-engine",
      "memory",
      "--authn-method",
      "preshared",
      "--playground-enabled=false",
    ],
    { encoding: "utf8", env: { ...process.env, OPENFGA_AUTHN_PRESHARED_KEYS: secret } },
  ).trim();
  try {
    const address = docker("port", container, "8080/tcp");
    assert.match(address, /^127\.0\.0\.1:\d+$/);
    const upstream = "http://" + address;
    await ready(upstream + "/healthz");
    const fgaPort = await proxy((host) => (host === "127.0.0.1:" + fgaPort ? upstream : null));
    await withIssuer(
      async ({ issuer, origin, adminToken, loginToken }) => {
        issuerOrigin = origin;
        // Bind every long-lived proxy before choosing product endpoints. A
        // released backend port must not be taken by a later proxy or issuer.
        const products = new Map();
        const browserPort = await proxy((host) => products.get(host));
        const [ledgerPort, supportPort] = await Promise.all([getLoopbackPort(), getLoopbackPort()]);
        const ports = [issuerPort, fgaPort, browserPort, ledgerPort, supportPort];
        assert.equal(new Set(ports).size, ports.length, "Distinct reference endpoints required");
        products.set("ledger.example.invalid", "http://127.0.0.1:" + ledgerPort);
        products.set("support.example.invalid", "http://127.0.0.1:" + supportPort);
        const env = Object.fromEntries(
          Object.entries(process.env).filter(
            ([name]) =>
              !/^(HEIMDALL_|RAILWAY_|PG|POSTGRES_|DEBUG|NODE_TLS_REJECT_UNAUTHORIZED)/.test(name),
          ),
        );
        const child = spawn("python3", ["tests/integration/postgres-records.py"], {
          stdio: "inherit",
          env: {
            ...env,
            ...darwinTestRoots(),
            NODE_EXTRA_CA_CERTS: cert,
            SSL_CERT_FILE: cert,
            PYTHONDONTWRITEBYTECODE: "1",
            HEIMDALL_PROBE_ZITADEL_ISSUER: issuer,
            HEIMDALL_PROBE_ZITADEL_PAT: adminToken,
            HEIMDALL_PROBE_ZITADEL_LOGIN_PAT: loginToken,
            HEIMDALL_PROBE_OPENFGA_URL: "https://127.0.0.1:" + fgaPort,
            HEIMDALL_PROBE_OPENFGA_KEY: secret,
            HEIMDALL_PROBE_REFERENCE_PRODUCTS: "1",
            HEIMDALL_PROBE_BUSINESS_WRITE: "1",
            HEIMDALL_PROBE_REVOCATION_RACE: "1",
            HEIMDALL_PROBE_TENANT_MATRIX: "1",
            HEIMDALL_FUNCTIONAL_LEDGER_PORT: String(ledgerPort),
            HEIMDALL_FUNCTIONAL_SUPPORT_PORT: String(supportPort),
            HEIMDALL_FUNCTIONAL_PORT: String(browserPort),
            HEIMDALL_FUNCTIONAL_CERT_PIN: pin,
          },
        });
        const [code] = await once(child, "close");
        assert.equal(code, 0, "Reference journey failed");
      },
      { externalURL: "https://localhost:" + issuerPort },
    );
  } finally {
    docker("rm", "-f", "-v", container);
  }
}

try {
  await run();
} finally {
  for (const server of proxies) {
    server.close();
    server.closeAllConnections();
  }
  rmSync(dir, { recursive: true, force: true });
}
