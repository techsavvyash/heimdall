const stderrLimit = 8192;
const classifiers = [
  [
    "bind-collision",
    /^(?:Error: listen EADDRINUSE: address already in use(?: [^\s]{1,128})?|listen tcp[46]? [^\s]{1,128}: bind: address already in use)$/,
  ],
  [
    "missing-provider-config",
    /^(?:Error: )?Missing environment variable HEIMDALL_(?:CLIENT_SECRET|ZITADEL_API_AUDIENCE|FEDERATION_CREDENTIAL|PROVIDER_SETTINGS_TOKEN)$/,
  ],
  [
    "provider-config-rejected",
    /^Invalid (?:provider settings (?:configuration|manifest)|federation policies)$/,
  ],
  [
    "storage-config-rejected",
    /^Invalid (?:Heimdall storage configuration|database configuration: (?:DATABASE_URL|HEIMDALL_KEY_DATABASE_URL|SUPPORT_DATABASE_URL|HEIMDALL_EXPORT_DATABASE_URL))$/,
  ],
  [
    "sdk-config-rejected",
    /^(?:(?:Heimdall|Session|Discovery) startup: |HeimdallError: )invalid_argument$/,
  ],
  [
    "sdk-startup-unavailable",
    /^(?:(?:Heimdall|Session|Discovery) startup: |HeimdallError: )(?:unavailable|deadline_exceeded)$/,
  ],
  ["http-server-stopped", /^Support HTTP server stopped$/],
];

function classify(tail) {
  const lines = tail.toString("utf8").split("\n");
  for (const line of lines.reverse()) {
    const message = line.replace(/^\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}:\d{2} /, "").trimEnd();
    const kind = classifiers.find(([, pattern]) => pattern.test(message))?.[0];
    if (kind) return kind;
  }
  return "unclassified";
}

export function monitorReferenceStartup(child) {
  let tail = Buffer.alloc(0);
  let recording = true;
  let spawnFailure;
  child.stderr.on("data", (chunk) => {
    if (!recording) return;
    const suffix = chunk.subarray(-stderrLimit);
    tail = Buffer.concat([
      tail.subarray(Math.max(0, tail.length + suffix.length - stderrLimit)),
      suffix,
    ]);
  });
  child.once("error", ({ code }) => {
    spawnFailure = code === "ENOENT" || code === "EACCES" ? "command-unavailable" : "spawn-failed";
  });
  return {
    exited() {
      return spawnFailure !== undefined || child.exitCode !== null || child.signalCode !== null;
    },
    stopRecording() {
      // Keep draining the pipe for the lifetime of the backend.
      const hint = spawnFailure ?? classify(tail);
      recording = false;
      tail = Buffer.alloc(0);
      return hint;
    },
  };
}

export function referenceProbe(response, health, expectedRun, functional, remote) {
  if (!response) return { category: "no-response" };
  if (!response.ok) {
    const family = Math.trunc(response.status / 100);
    return { category: family >= 1 && family <= 5 ? `http-${family}xx` : "invalid-http-status" };
  }
  if (health === null) return { category: "http-2xx-invalid-health-json" };
  if (!health?.ready) return { category: "http-2xx-not-ready" };
  if ((functional || remote) && health.verificationRun !== expectedRun)
    return { category: "http-2xx-verification-run-mismatch" };
  if (remote && !health.deployment) return { category: "http-2xx-missing-deployment" };
  return { category: "http-2xx-ready", deployment: health.deployment };
}
