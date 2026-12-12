#!/usr/bin/env bash
# Keep the customer directory entirely inside the disposable test namespace.
set -euo pipefail
umask 077
: "${HEIMDALL_ENTERPRISE_EVIDENCE:?Missing observation destination}"
test ! -e "$HEIMDALL_ENTERPRISE_EVIDENCE"
docker build --file tests/issuer/Dockerfile --tag heimdall-qualification:local .
docker build --file tests/identity/enterprise/Dockerfile --tag heimdall-federation:local .
container=$(docker create --network none \
  --env HEIMDALL_ENTERPRISE_EVIDENCE=/tmp/enterprise.json heimdall-federation:local)
trap 'docker rm -fv "$container" >/dev/null' EXIT
docker start --attach "$container"
test "$(docker inspect --format '{{.State.ExitCode}}' "$container")" = 0
docker cp "$container:/tmp/enterprise.json" "$HEIMDALL_ENTERPRISE_EVIDENCE"
test -s "$HEIMDALL_ENTERPRISE_EVIDENCE"
