#!/usr/bin/env bash
# Use a clean checkout. Never point the smoke test at a developer's existing data.
set -euo pipefail
umask 077
cd "$(dirname "$0")/../.."
test ! -e deploy/local/secrets && test ! -e deploy/local/.env || {
  echo 'The adoption checks require a clean checkout with no local credentials.' >&2
  exit 1
}
stack=${1:?Choose compose or helm}
export HEIMDALL_DEMO_STACK=$stack
case "$stack" in
  compose | helm) ;;
  *) exit 2 ;;
esac
lab="heimdall-check-$(openssl rand -hex 6)"
private=$(mktemp -d "${TMPDIR:-/tmp}/heimdall-adoption.XXXXXXXX")
collect_images() {
  if [ "$stack" = compose ]; then
    compose config --images
  else
    for space in heimdall heimdall-db; do
      kubectl --kubeconfig "$state/kubeconfig" --namespace "$space" get pods \
        -o jsonpath='{range .items[*]}{range .spec.containers[*]}{.image}{"\n"}{end}{end}'
    done
  fi
}
cluster=deploy/local/cluster/demo.sh
overlay=()
compose() {
  docker compose --project-name "$lab" --project-directory deploy/local \
    -f deploy/local/compose.yaml "${overlay[@]}" "$@"
}
state=deploy/local/secrets/kind
kube() {
  kubectl --kubeconfig "$state/kubeconfig" --namespace heimdall "$@"
}
cleanup() {
  status=$?
  set +e
  if [ "$stack" = compose ]; then
    if [ "$status" != 0 ]; then
      compose ps -a --format 'table {{.Service}}\t{{.Status}}'
    fi
    compose down --volumes --remove-orphans
  elif [ -e "$state/cluster" ]; then
    if [ "$status" != 0 ] && [ -s "$state/kubeconfig" ]; then
      kube get pods,jobs
      kube get events -o 'custom-columns=REASON:.reason,OBJECT:.involvedObject.name,COUNT:.count'
    fi
    "$cluster" stop
  fi
  rm -rf -- "$private"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 1' INT TERM
deploy/local/init.sh
pnpm run build
(cd examples/support && go build -trimpath -mod=readonly -o "$private/documents" ./cmd/documents)
fingerprint() {
  shasum -a 256 deploy/local/.env deploy/local/secrets/{login,fixture-admin}.{crt,key}
}
secrets_before=$(fingerprint)
deploy/local/init.sh
test "$secrets_before" = "$(fingerprint)"
if [ "$stack" = compose ]; then
  docker compose version
  compose config --quiet
  compose up -d --wait --wait-timeout 300
else
  kind version
  helm version --short
  helm lint --strict deploy/helm/heimdall
  helm template heimdall deploy/helm/heimdall >/dev/null
  "$cluster" start
  server_version=$(kube version -o json | jq -er '.serverVersion.gitVersion')
  echo "$server_version"
  if [ -n "${HEIMDALL_KUBERNETES_EVIDENCE:-}" ]; then
    (set -C; printf '%s\n' "$server_version" > "$HEIMDALL_KUBERNETES_EVIDENCE")
  fi
  test -z "$(kube get secret heimdall-fixture-admin --ignore-not-found --output name)"
fi
node tests/adoption/readiness.mjs clean
if [ "$stack" = compose ]; then
  overlay=(-f deploy/local/compose.fixture.yaml)
  compose up -d --wait --wait-timeout 300
else
  "$cluster" enable-fixture
fi
node tests/adoption/readiness.mjs fixture
collect_images > "$private/images"
node tests/adoption/documents.mjs empty "$private"
node --experimental-test-module-mocks tests/adoption/delayed-seed.mjs
node tests/adoption/documents.mjs install "$private"
if [ "$stack" = compose ]; then
  compose down
  compose up -d --wait --wait-timeout 300
else
  "$cluster" upgrade
fi
test "$secrets_before" = "$(fingerprint)"
node tests/adoption/readiness.mjs restart
collect_images > "$private/images"
node examples/ledger/documents/launcher.mjs seed
node tests/adoption/documents.mjs upgrade "$private"
echo "Verified $stack readiness, opt-in bootstrap, stable keys and restart"
