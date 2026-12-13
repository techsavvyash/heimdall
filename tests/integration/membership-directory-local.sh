#!/bin/sh
set -eu
cd "$(git rev-parse --show-toplevel)"

image=$(node -p 'require("./deploy/verification/versions.json").openfga.image')
key=$(openssl rand -hex 24)
container=$(docker run --rm -d -p 127.0.0.1::8080 "$image" run --datastore-engine memory --authn-method preshared --authn-preshared-keys "$key" --playground-enabled=false)
trap 'docker stop "$container" >/dev/null 2>&1 || true' EXIT
address=$(docker port "$container" 8080/tcp)
attempt=0
until curl --silent --fail --max-time 2 "http://$address/healthz" >/dev/null; do
  attempt=$((attempt + 1))
  if [ "$attempt" -ge 60 ]; then
    echo "Pinned OpenFGA did not become ready" >&2
    exit 1
  fi
  sleep 0.5
done

export HEIMDALL_TEST_MEMBER_DIRECTORY_OPENFGA="http://$address"
export HEIMDALL_TEST_MEMBER_DIRECTORY_OPENFGA_KEY="$key"
pnpm --filter @techsavvyash/heimdall-sdk exec vitest run test/runtime.test.ts -t 'managed member directories'
go -C sdk/go test -race -count=1 -run '^TestPublicMembershipDirectory$' .
