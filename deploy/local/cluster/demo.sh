#!/bin/sh
set -eu
umask 077

usage() {
  echo "Run deploy/local/cluster/demo.sh with start, enable-fixture, upgrade or stop." >&2
  exit 1
}

fail() {
  printf '%s\n' "$1" >&2
  exit 1
}

[ "$#" -eq 1 ] || usage
action=$1
case "$action" in start|enable-fixture|upgrade|stop) ;; *) usage ;; esac

script_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
local_dir=$(dirname -- "$script_dir")
chart_dir="$local_dir/../helm/heimdall"
state="$local_dir/secrets/kind"
config="$state/kubeconfig"
lock="$local_dir/secrets/.kind-lock"

command -v kind >/dev/null || fail "Install Kind to use the Kubernetes demo."
export KIND_EXPERIMENTAL_PROVIDER=docker

if [ "$action" = start ]; then
  "$local_dir/init.sh"
  mkdir -p "$state"
fi
if [ ! -d "$state" ]; then
  [ "$action" = stop ] && exit 0
  fail "Run the start command first."
fi
if [ -L "$state" ] || [ -L "$config" ] || [ -L "$state/cluster" ]; then
  fail "The demo cluster directory, kubeconfig and cluster marker must be local files."
fi
mkdir "$lock" 2>/dev/null || fail "Another demo cluster command is running or left a lock."
staging=
cleanup() {
  if [ -n "$staging" ]; then rm -rf "$staging"; fi
  rmdir "$lock"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

if [ ! -s "$state/cluster" ]; then
  [ "$action" = start ] || fail "No launcher-owned Kind cluster was recorded."
  cluster="heimdall-demo-$(openssl rand -hex 6)"
  known_clusters=$(kind get clusters)
  if printf '%s\n' "$known_clusters" | grep -Fxq -- "$cluster"; then
    fail "The generated Kind cluster name was already in use. Run start again."
  fi
  printf '%s\n' "$cluster" > "$state/cluster"
fi
cluster=$(cat "$state/cluster")
case "$cluster" in heimdall-demo-*) ;; *) fail "Invalid demo cluster marker." ;; esac
cluster_suffix=${cluster#heimdall-demo-}
case "$cluster_suffix" in *[!0-9a-f]*) fail "Invalid demo cluster marker." ;; esac
[ "${#cluster_suffix}" -eq 12 ] || fail "Invalid demo cluster marker."
context="kind-$cluster"

kube() {
  kubectl --kubeconfig "$config" --context "$context" "$@"
}

stop_forward() {
  forward_pid_file="$state/$1.pid"
  [ -s "$forward_pid_file" ] || return 0
  forward_pid=$(cat "$forward_pid_file")
  case "$forward_pid" in ''|*[!0-9]*) fail "Invalid port-forward process marker." ;; esac
  forward_command=$(ps -ww -p "$forward_pid" -o command= 2>/dev/null || true)
  case "$forward_command" in
    *"kubectl --kubeconfig $config --context $context"*"port-forward"*)
      kill "$forward_pid" 2>/dev/null || true
      for attempt in 1 2 3 4 5; do
        forward_command=$(ps -ww -p "$forward_pid" -o command= 2>/dev/null || true)
        case "$forward_command" in
          *"kubectl --kubeconfig $config --context $context"*"port-forward"*) sleep 1 ;;
          *) break ;;
        esac
      done
      ;;
  esac
  rm -f "$forward_pid_file"
}

stop_forwards() {
  stop_forward issuer
  stop_forward openfga
  stop_forward postgres
}

if [ "$action" = stop ]; then
  stop_forwards
  kind delete cluster --name "$cluster" --kubeconfig "$config"
  rm -rf "$state"
  printf '%s\n' "Removed the disposable Kind cluster and its demo data."
  exit 0
fi

command -v kubectl >/dev/null || fail "Install kubectl to use the Kubernetes demo."
command -v helm >/dev/null || fail "Install Helm to use the Kubernetes demo."

issuer_port=${HEIMDALL_LOCAL_ISSUER_PORT:-8088}
openfga_port=${HEIMDALL_LOCAL_OPENFGA_PORT:-8089}
postgres_port=${HEIMDALL_LOCAL_POSTGRES_PORT:-55432}
for port in "$issuer_port" "$openfga_port" "$postgres_port"; do
  case "$port" in ''|0*|*[!0-9]*) fail "Specify numeric demo ports between 1024 and 65535." ;; esac
  [ "${#port}" -le 5 ] && [ "$port" -ge 1024 ] && [ "$port" -le 65535 ] ||
    fail "Specify numeric demo ports between 1024 and 65535."
done
[ "$issuer_port" != "$openfga_port" ] && [ "$issuer_port" != "$postgres_port" ] &&
  [ "$openfga_port" != "$postgres_port" ] || fail "Select three distinct demo ports."

ports="$issuer_port $openfga_port $postgres_port"
if [ -e "$state/ports" ]; then
  [ "$(cat "$state/ports")" = "$ports" ] || fail "Reuse the original demo ports for this cluster."
else
  printf '%s\n' "$ports" > "$state/ports"
fi

clusters=$(kind get clusters)
if ! printf '%s\n' "$clusters" | grep -Fxq -- "$cluster"; then
  [ "$action" = start ] || fail "The recorded Kind cluster was not found. Run start first."
  [ ! -s "$config" ] || fail "The recorded cluster is absent. Stop it explicitly before creating another."
  kind create cluster --name "$cluster" --config "$script_dir/kind.yaml" \
    --kubeconfig "$config" --wait 180s
fi

# Read the cluster connection directly from Kind instead of an ambient context.
staging=$(mktemp -d "$state/.bootstrap.XXXXXX")
kind get kubeconfig --name "$cluster" > "$staging/kubeconfig"
mv "$staging/kubeconfig" "$config"
[ "$(kube config current-context)" = "$context" ] || fail "The kubeconfig does not select the demo cluster."

create_namespace() {
  kube create namespace "$1" --dry-run=client -o yaml | kube apply -f - >/dev/null
}

# Existing secret values are compared without displaying them or replacing them.
ensure_secret() {
  secret_namespace=$1
  secret_name=$2
  shift 2
  if kube -n "$secret_namespace" get secret "$secret_name" -o name >/dev/null 2>&1; then
    for secret_entry in "$@"; do
      secret_key=${secret_entry%%=*}
      secret_file=${secret_entry#*=}
      secret_expected=$(openssl base64 -A -in "$secret_file")
      secret_actual=$(kube -n "$secret_namespace" get secret "$secret_name" \
        -o "go-template={{index .data \"$secret_key\"}}")
      [ "$secret_actual" = "$secret_expected" ] ||
        fail "The existing $secret_namespace/$secret_name Secret differs from the demo credentials."
    done
    return
  fi

  for secret_entry in "$@"; do
    shift
    set -- "$@" "--from-file=$secret_entry"
  done
  kube -n "$secret_namespace" create secret generic "$secret_name" "$@" >/dev/null
}

create_namespace heimdall
create_namespace heimdall-db

# The generated shell assignments use a safe alphabet and belong to this checkout.
. "$local_dir/.env"
printf '%s' "$HEIMDALL_POSTGRES_ADMIN_PASSWORD" > "$staging/admin-password"
printf '%s' "$HEIMDALL_ZITADEL_DB_PASSWORD" > "$staging/zitadel-password"
printf '%s' "$HEIMDALL_OPENFGA_DB_PASSWORD" > "$staging/openfga-password"
printf '%s' "$HEIMDALL_ZITADEL_MASTERKEY" > "$staging/masterkey"
printf '%s' "$HEIMDALL_ZITADEL_ADMIN_PASSWORD" > "$staging/first-admin-password"
printf '%s' "$HEIMDALL_ZITADEL_LOGIN_COOKIE_SECRET" > "$staging/cookie-secret"
printf '%s' "$HEIMDALL_OPENFGA_KEY" > "$staging/api-key"
printf 'postgresql://openfga:%s@postgresql.heimdall-db.svc.cluster.local:5432/openfga?sslmode=disable' \
  "$HEIMDALL_OPENFGA_DB_PASSWORD" > "$staging/uri"

ensure_secret heimdall-db postgres-bootstrap \
  "admin-password=$staging/admin-password" \
  "zitadel-password=$staging/zitadel-password" \
  "openfga-password=$staging/openfga-password"
ensure_secret heimdall heimdall-zitadel-database "password=$staging/zitadel-password"
ensure_secret heimdall heimdall-openfga-database "uri=$staging/uri"
ensure_secret heimdall heimdall-zitadel-masterkey "masterkey=$staging/masterkey"
ensure_secret heimdall heimdall-zitadel-admin "password=$staging/first-admin-password"
ensure_secret heimdall heimdall-login-service-key \
  "tls.crt=$local_dir/secrets/login.crt" "tls.key=$local_dir/secrets/login.key"
ensure_secret heimdall heimdall-login-cookie "cookie-secret=$staging/cookie-secret"
ensure_secret heimdall heimdall-openfga "api-key=$staging/api-key"

fixture_secret=
if [ "$action" = enable-fixture ] || [ -e "$state/fixture-enabled" ]; then
  fixture_secret=heimdall-fixture-admin
  ensure_secret heimdall "$fixture_secret" "tls.crt=$local_dir/secrets/fixture-admin.crt"
fi

kube -n heimdall-db create configmap postgres-init \
  --from-file="postgres-init.sh=$local_dir/postgres-init.sh" --dry-run=client -o yaml |
  kube -n heimdall-db apply -f - >/dev/null
kube -n heimdall-db apply -f "$script_dir/postgres.yaml"
kube -n heimdall-db rollout status statefulset/postgresql --timeout=180s
helm --kubeconfig "$config" --kube-context "$context" upgrade --install heimdall "$chart_dir" \
  --namespace heimdall --wait --timeout 12m \
  --set-string issuer.host=127.0.0.1 --set "issuer.port=$issuer_port" --set issuer.tls=false \
  --set "postgres.zitadel.host=postgresql.heimdall-db.svc.cluster.local" \
  --set postgres.zitadel.sslMode=disable \
  --set-string "bootstrap.fixtureAdminSecret=$fixture_secret"
if [ -n "$fixture_secret" ]; then
  touch "$state/fixture-enabled"
fi

start_forward() {
  forwarding_name=$1
  forwarding_namespace=$2
  forwarding_port=$3
  forwarding_target=$4
  forwarding_service=$5
  forwarding_log="$state/$forwarding_name.log"

  nohup kubectl --kubeconfig "$config" --context "$context" -n "$forwarding_namespace" \
    port-forward --address 127.0.0.1 "service/$forwarding_service" \
    "$forwarding_port:$forwarding_target" </dev/null >"$forwarding_log" 2>&1 &
  forwarding_pid=$!
  printf '%s\n' "$forwarding_pid" > "$state/$forwarding_name.pid"
  attempts=0
  while kill -0 "$forwarding_pid" 2>/dev/null && [ "$attempts" -lt 20 ]; do
    if grep -Fq "Forwarding from 127.0.0.1:$forwarding_port -> " "$forwarding_log"; then
      return
    fi
    attempts=$((attempts + 1))
    sleep 1
  done
  stop_forward "$forwarding_name"
  fail "Could not forward $forwarding_name. Check $forwarding_log and stop Compose if it owns the port."
}

stop_forwards
start_forward issuer heimdall "$issuer_port" 8080 heimdall-edge
start_forward openfga heimdall "$openfga_port" 8080 heimdall-openfga
start_forward postgres heimdall-db "$postgres_port" 5432 postgresql

printf 'Issuer at http://127.0.0.1:%s\nOpenFGA at http://127.0.0.1:%s\nPostgreSQL at 127.0.0.1:%s\nKubeconfig at %s\n' \
  "$issuer_port" "$openfga_port" "$postgres_port" "$config"
