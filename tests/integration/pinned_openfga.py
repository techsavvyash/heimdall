"""Disposable pinned OpenFGA for the public SDK administration matrix."""
from contextlib import contextmanager
import json
import os
import secrets
import subprocess
import time
import urllib.error
import urllib.request
import urllib.parse
import uuid


@contextmanager
def pinned_openfga(root):
    project = "heimdall-admin-" + uuid.uuid4().hex[:12]
    external = os.environ.get("HEIMDALL_TEST_PINNED_OPENFGA_URL")
    origin = urllib.parse.urlsplit(external or "")
    if external and (origin.scheme != "https" or not origin.hostname or origin.username is not None
                     or origin.path or origin.query or origin.fragment or not os.environ.get("HEIMDALL_PROBE_OPENFGA_KEY")):
        raise ValueError("External verification requires an HTTPS OpenFGA origin and a credential")
    key = os.environ["HEIMDALL_PROBE_OPENFGA_KEY"] if external else secrets.token_hex(32)
    env = dict(os.environ, HEIMDALL_PROBE_POSTGRES_PASSWORD=secrets.token_hex(32),
               HEIMDALL_PROBE_OPENFGA_KEY=key)
    command = ["docker", "compose", "-p", project, "-f", "deploy/verification/compose.yaml",
               "-f", "deploy/verification/recovery.compose.yaml"]
    url = external or "http://127.0.0.1:8080"
    stores = []

    def compose(*args):
        return subprocess.check_output(command + list(args), env=env, cwd=root, text=True, timeout=120)

    class RejectRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *args, **kwargs):
            return None

    opener = urllib.request.build_opener(RejectRedirect())

    def request(path, body=None, method=None):
        req = urllib.request.Request(url + path, data=json.dumps(body).encode() if body is not None else None,
                                     headers={"Authorization": "Bearer " + key, "Content-Type": "application/json"}, method=method)
        with opener.open(req, timeout=5) as response:
            return None if response.status == 204 else json.load(response)

    try:
        if not external:
            compose("up", "-d", "--wait", "postgres")
            compose("run", "--rm", "migrate")
            compose("up", "-d", "openfga")
        for _ in range(60):
            try:
                request("/healthz")
                break
            except (OSError, urllib.error.URLError):
                time.sleep(0.25)
        else:
            raise RuntimeError("Pinned OpenFGA readiness deadline")
        fixture = json.loads((root / "contracts/fixtures/tenant-model-v1.json").read_text())
        model = next(item["expected"]["model"] for item in fixture if item["name"] == "ledger")
        scopes = {}
        for language in ("ts", "go"):
            store = request("/stores", {"name": project + "-" + language})["id"]
            stores.append(store)
            model_id = request(f"/stores/{store}/authorization-models", model)["authorization_model_id"]
            scopes[language] = {"url": url, "storeId": store, "modelId": model_id}
        yield dict(HEIMDALL_TEST_PINNED_OPENFGA=json.dumps(scopes), HEIMDALL_TEST_PINNED_OPENFGA_KEY=key)
    finally:
        if external:
            failures = []
            for store in stores:
                try:
                    request(f"/stores/{store}", method="DELETE")
                except (OSError, urllib.error.URLError):
                    failures.append(store)
            if failures:
                raise RuntimeError(f"Verification store cleanup failed for {failures}")
        else:
            compose("down", "--volumes", "--remove-orphans")
