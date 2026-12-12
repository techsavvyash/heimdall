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

script_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd -P)
local_dir=$(dirname -- "$script_dir")
chart_dir="$local_dir/../helm/heimdall"
state="$local_dir/secrets/kind"
config="$state/kubeconfig"
lock="$local_dir/secrets/.kind-lock"

command -v kind >/dev/null || fail "Install Kind to use the Kubernetes demo."
command -v docker >/dev/null || fail "Install Docker to use the Kubernetes demo."
export KIND_EXPERIMENTAL_PROVIDER=docker

for path in "$local_dir/secrets" "$local_dir/secrets/stack.env" "$state" "$state/demo" \
  "$local_dir/secrets/login.key" "$local_dir/secrets/login.crt" \
  "$local_dir/secrets/fixture-admin.key" "$local_dir/secrets/fixture-admin.crt" \
  "$config" "$state/cluster" \
  "$state/owner" "$state/ports" "$state/fixture-enabled" \
  "$state/issuer.pid" "$state/openfga.pid" "$state/postgres.pid" \
  "$state/issuer.log" "$state/openfga.log" "$state/postgres.log"; do
  [ ! -L "$path" ] || fail "Demo directories and launcher files must not be symlinks."
done
if [ "$action" = start ]; then
  "$local_dir/init.sh"
  mkdir -p "$state"
fi
if [ ! -d "$state" ]; then
  [ "$action" = stop ] && exit 0
  fail "Run the start command first."
fi
if [ "$action" = stop ] && [ ! -e "$state/cluster" ]; then
  [ ! -e "$state/owner" ] && [ ! -e "$config" ] ||
    fail "The demo cluster marker is missing beside existing cluster credentials."
  exit 0
fi
if [ "$action" != stop ]; then
  command -v kubectl >/dev/null || fail "Install kubectl to use the Kubernetes demo."
  command -v helm >/dev/null || fail "Install Helm to use the Kubernetes demo."
fi
mkdir "$lock" 2>/dev/null || fail "Another demo cluster command is running or left a lock."
staging=
pending_forward=
switching_forwards=false
cleanup() {
  if [ -n "$pending_forward" ]; then
    kill -TERM "$pending_forward" 2>/dev/null || true
    wait "$pending_forward" 2>/dev/null || true
  fi
  if "$switching_forwards"; then stop_forwards || true; fi
  if [ -n "$staging" ]; then rm -rf "$staging"; fi
  rmdir "$lock"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

issuer_port=8088
openfga_port=8089
postgres_port=55432
ports="$issuer_port $openfga_port $postgres_port"

kube() {
  kubectl --kubeconfig "$config" --context "$context" "$@"
}

forward_endpoint() {
  case "$1" in
    issuer) forward_namespace=heimdall forward_service=heimdall-edge forward_port=$issuer_port forward_target=8080 ;;
    openfga) forward_namespace=heimdall forward_service=heimdall-openfga forward_port=$openfga_port forward_target=8080 ;;
    postgres) forward_namespace=heimdall-db forward_service=postgresql forward_port=$postgres_port forward_target=5432 ;;
  esac
}

forward_command() {
  printf 'kubectl --kubeconfig %s --context %s -n %s port-forward --address 127.0.0.1 service/%s %s:%s' \
    "$config" "$context" "$forward_namespace" "$forward_service" "$forward_port" "$forward_target"
}

forward_running() {
  [ "$(LC_ALL=C ps -ww -p "$pid" -o command= 2>/dev/null)" = "$expected_command" ] &&
    [ "$(LC_ALL=C ps -p "$pid" -o lstart= 2>/dev/null)" = "$started_at" ]
}

stop_forward() {
  pid_file="$state/$1.pid"
  if [ ! -s "$pid_file" ]; then
    rm -f "$pid_file"
    return
  fi
  pid=$(sed -n '1p' "$pid_file")
  case "$pid" in ''|0*|*[!0-9]*) pid=0 ;; esac
  if [ "${#pid}" -gt 10 ] || [ "$pid" -le 1 ]; then
    printf 'Invalid %s port-forward process marker.\n' "$1" >&2
    return 1
  fi
  forward_endpoint "$1"
  expected_command=$(forward_command)
  started_at=$(sed -n '2p' "$pid_file")
  # Older launchers only recorded the PID. Match the exact launcher command.
  if [ -z "$started_at" ]; then
    started_at=$(LC_ALL=C ps -p "$pid" -o lstart= 2>/dev/null || true)
  fi
  if forward_running; then
    kill -TERM "$pid" 2>/dev/null || true
    for attempt in 1 2 3 4 5; do
      forward_running || break
      sleep 1
    done
    if forward_running; then
      kill -KILL "$pid" 2>/dev/null || true
      sleep 1
    fi
    if forward_running; then
      printf 'Could not stop the %s port-forward. Its process marker was retained.\n' "$1" >&2
      return 1
    fi
  fi
  rm -f "$pid_file"
}

stop_forwards() {
  status=0
  stop_forward issuer || status=1
  stop_forward openfga || status=1
  stop_forward postgres || status=1
  return "$status"
}

engine_id=$(docker info --format '{{.ID}}')
[ -n "$engine_id" ] || fail "Could not identify the Docker daemon for the Kind demo."
clusters=$(kind get clusters)
if [ ! -s "$state/cluster" ]; then
  [ "$action" = start ] || fail "No launcher-owned Kind cluster was recorded."
  [ ! -e "$state/owner" ] && [ ! -e "$config" ] ||
    fail "The demo cluster marker is missing beside existing cluster credentials."
  cluster="heimdall-demo-$(openssl rand -hex 6)"
  if printf '%s\n' "$clusters" | grep -Fxq -- "$cluster"; then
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
if [ -e "$state/ports" ]; then
  recorded_ports=$(cat "$state/ports")
  if [ "$action" = stop ]; then
    # Read the previous launcher's ports only to recognize its own processes.
    read -r issuer_port openfga_port postgres_port extra < "$state/ports"
    [ -z "$extra" ] || fail "Invalid demo port marker."
    for port in "$issuer_port" "$openfga_port" "$postgres_port"; do
      case "$port" in ''|*[!0-9]*) fail "Invalid demo port marker." ;; esac
    done
  else
    [ "$recorded_ports" = "$ports" ] ||
      fail "The Documents demo requires ports 8088, 8089 and 55432. Stop the old lab before starting this one."
  fi
elif [ "$action" != stop ]; then
  printf '%s\n' "$ports" > "$state/ports"
fi

if [ -e "$state/owner" ]; then
  [ "$(sed -n '1p' "$state/owner")" = "$engine_id" ] ||
    fail "Use the Docker daemon that created this Kind demo."
  owned_node=$(sed -n '2p' "$state/owner")
  [ -n "$owned_node" ] || fail "The demo cluster ownership record is incomplete."
else
  owned_node=
fi

staging=$(mktemp -d "$state/.bootstrap.XXXXXX")
cluster_exists=false
created_cluster=false
if printf '%s\n' "$clusters" | grep -Fxq -- "$cluster"; then
  cluster_exists=true
elif [ "$action" != stop ]; then
  [ "$action" = start ] || fail "The recorded Kind cluster was not found. Run start first."
  [ ! -s "$config" ] && [ -z "$owned_node" ] ||
    fail "The recorded cluster is absent. Stop it explicitly before creating another."
  kind create cluster --name "$cluster" --config "$script_dir/kind.yaml" \
    --kubeconfig "$staging/kubeconfig" --wait 180s
  cp "$staging/kubeconfig" "$config"
  cluster_exists=true
  created_cluster=true
fi

if "$cluster_exists"; then
  actual_node=$(docker inspect --type container --format '{{.Id}}' "$cluster-control-plane")
  [ -n "$actual_node" ] || fail "The demo cluster control plane could not be identified."
  if [ -n "$owned_node" ]; then
    [ "$actual_node" = "$owned_node" ] || fail "This Kind cluster is not owned by the demo launcher."
  elif ! "$created_cluster"; then
    # A previous launcher without a container ID can prove ownership with its original kubeconfig.
    kind get kubeconfig --name "$cluster" > "$staging/kubeconfig"
    [ -s "$config" ] && cmp -s "$config" "$staging/kubeconfig" ||
      fail "Could not verify ownership of the recorded Kind cluster."
  fi
  if [ -z "$owned_node" ]; then
    printf '%s\n%s\n' "$engine_id" "$actual_node" > "$staging/owner"
    mv "$staging/owner" "$state/owner"
  fi
elif [ -s "$config" ] && [ -z "$owned_node" ]; then
  fail "Could not verify the Docker daemon for the recorded Kind cluster."
fi

if [ "$action" = stop ]; then
  stop_forwards
  if "$cluster_exists"; then
    [ "$(docker inspect --type container --format '{{.Id}}' "$cluster-control-plane")" = "$actual_node" ] ||
      fail "The demo cluster changed before it could be stopped."
    kind delete cluster --name "$cluster" --kubeconfig "$config"
  fi
  rm -f "$config" "$state/cluster" "$state/owner" "$state/ports" "$state/fixture-enabled" \
    "$state/issuer.log" "$state/openfga.log" "$state/postgres.log"
  if [ -d "$state/demo" ]; then
    for generated in accounts.json runtime.json .env.documents-provider.json \
      .env.documents-database.json .env.documents-runtime-key.json; do
      if [ -f "$state/demo/$generated" ] || [ -L "$state/demo/$generated" ]; then
        rm -f "$state/demo/$generated"
      fi
    done
    rmdir "$state/demo" 2>/dev/null || true
  fi
  rm -rf "$staging"
  staging=
  rmdir "$state" 2>/dev/null || true
  printf '%s\n' "Removed the disposable Kind demo cluster and its generated credentials."
  exit 0
fi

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
[ "$local_dir/.env" -ef "$local_dir/secrets/stack.env" ] ||
  fail "Restore the local secrets with deploy/local/init.sh before continuing."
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
  name=$1
  forward_endpoint "$name"
  log="$state/$name.log"
  expected_command=$(forward_command)

  launch_interrupted=false
  trap 'launch_interrupted=true' HUP INT TERM
  nohup kubectl --kubeconfig "$config" --context "$context" -n "$forward_namespace" \
    port-forward --address 127.0.0.1 "service/$forward_service" \
    "$forward_port:$forward_target" </dev/null >"$log" 2>&1 &
  child=$!
  pending_forward=$child
  trap 'exit 1' HUP INT TERM
  if "$launch_interrupted"; then exit 1; fi
  attempts=0
  while [ "$attempts" -lt 20 ]; do
    child_command=$(LC_ALL=C ps -ww -p "$child" -o command= 2>/dev/null || true)
    [ -n "$child_command" ] || break
    if [ "$child_command" = "$expected_command" ]; then
      started_at=$(LC_ALL=C ps -p "$child" -o lstart= 2>/dev/null || true)
      if [ -n "$started_at" ]; then
        if [ -n "$pending_forward" ]; then
          printf '%s\n%s\n' "$child" "$started_at" > "$staging/$name.pid"
          mv "$staging/$name.pid" "$state/$name.pid"
          pending_forward=
        fi
        if grep -Fq "Forwarding from 127.0.0.1:$forward_port -> " "$log"; then return; fi
      fi
    fi
    attempts=$((attempts + 1))
    sleep 1
  done
  fail "Could not forward $name. Check $log and stop Compose if it owns the port."
}

switching_forwards=true
stop_forwards
start_forward issuer
start_forward openfga
start_forward postgres
switching_forwards=false

printf 'Issuer at http://127.0.0.1:%s\nOpenFGA at http://127.0.0.1:%s\nPostgreSQL at 127.0.0.1:%s\nKubeconfig at %s\n' \
  "$issuer_port" "$openfga_port" "$postgres_port" "$config"
