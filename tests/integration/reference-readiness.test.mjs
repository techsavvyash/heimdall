import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";
import { monitorReferenceStartup, referenceProbe } from "./reference-readiness.mjs";

function monitor() {
  const child = Object.assign(new EventEmitter(), {
    stderr: new PassThrough(),
    exitCode: null,
    signalCode: null,
  });
  return { child, startup: monitorReferenceStartup(child) };
}

test("classifies known startup failure lines across chunks without exposing their text", () => {
  const { child, startup } = monitor();
  child.stderr.write("private-config-with-credentials\nError: listen EADD");
  child.stderr.write("RINUSE: address already in use 127.0.0.1:12345\n");
  child.exitCode = 1;
  assert.equal(startup.exited(), true);
  assert.equal(startup.stopRecording(), "bind-collision");
  child.stderr.end("2026/12/12 16:45:00 Invalid provider settings configuration\n");
  assert.equal(startup.stopRecording(), "unclassified");
});

test("retains only the startup stderr suffix", () => {
  const { child, startup } = monitor();
  child.stderr.write("Error: Missing environment variable HEIMDALL_CLIENT_SECRET\n");
  child.stderr.end("private-data".repeat(1024));
  assert.equal(startup.stopRecording(), "unclassified");
});

test("labels known provider configuration failures and leaves arbitrary lines unclassified", () => {
  const missing = monitor();
  missing.child.stderr.end(
    "2026/12/12 16:45:00 Missing environment variable HEIMDALL_ZITADEL_API_AUDIENCE\n",
  );
  assert.equal(missing.startup.stopRecording(), "missing-provider-config");

  const unknown = monitor();
  unknown.child.stderr.end(
    'Unexpected private payload {"details":"Missing environment variable HEIMDALL_CLIENT_SECRET"}\n',
  );
  assert.equal(unknown.startup.stopRecording(), "unclassified");
});

test("classifies signal exits and spawn failures without forwarding the error", () => {
  const ended = monitor();
  ended.child.signalCode = "SIGTERM";
  assert.equal(ended.startup.exited(), true);

  const missing = monitor();
  missing.child.emit(
    "error",
    Object.assign(new Error("private executable path"), { code: "ENOENT" }),
  );
  assert.equal(missing.startup.exited(), true);
  assert.equal(missing.startup.stopRecording(), "command-unavailable");
});

test("describes the last HTTP category and preserves functional and remote readiness criteria", () => {
  const ok = new Response(null, { status: 200 });
  const ready = { ready: true, verificationRun: "previous", deployment: "current-deployment" };
  assert.deepEqual(referenceProbe(null, null, "expected", false, false), {
    category: "no-response",
  });
  assert.deepEqual(
    referenceProbe(new Response(null, { status: 503 }), null, "expected", false, false),
    {
      category: "http-5xx",
    },
  );
  assert.deepEqual(
    referenceProbe(new Response(null, { status: 302 }), null, "expected", false, true),
    {
      category: "http-3xx",
    },
  );
  assert.deepEqual(referenceProbe(ok, null, "expected", false, false), {
    category: "http-2xx-invalid-health-json",
  });
  assert.deepEqual(referenceProbe(ok, { ready: false }, "expected", false, false), {
    category: "http-2xx-not-ready",
  });
  assert.deepEqual(referenceProbe(ok, ready, "expected", true, false), {
    category: "http-2xx-verification-run-mismatch",
  });
  assert.deepEqual(referenceProbe(ok, ready, "expected", false, true), {
    category: "http-2xx-verification-run-mismatch",
  });
  assert.deepEqual(
    referenceProbe(ok, { ready: true, verificationRun: "expected" }, "expected", false, true),
    {
      category: "http-2xx-missing-deployment",
    },
  );
  assert.deepEqual(referenceProbe(ok, ready, "expected", false, false), {
    category: "http-2xx-ready",
    deployment: "current-deployment",
  });
  assert.deepEqual(referenceProbe(ok, ready, "previous", false, true), {
    category: "http-2xx-ready",
    deployment: "current-deployment",
  });
});
