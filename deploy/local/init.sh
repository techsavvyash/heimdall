#!/bin/sh
set -eu
umask 077

cd "$(dirname "$0")"
if ! mkdir .env.init-lock 2>/dev/null; then
  echo "Another initialization is running or left .env.init-lock behind." >&2
  exit 1
fi
trap 'rmdir .env.init-lock' EXIT
trap 'exit 1' HUP INT TERM

if [ ! -d secrets ]; then
  if [ -e .env ] || [ -L .env ]; then
    echo "Restore the original secrets directory before initializing again." >&2
    exit 1
  fi
  mkdir .env.init-lock/secrets
  trap 'rm -rf .env.init-lock/secrets; rmdir .env.init-lock' EXIT
  temp=.env.init-lock/secrets
  for identity in login fixture-admin; do
    if ! openssl req -x509 -newkey rsa:3072 -nodes -days 365       -subj "/CN=heimdall-dev-${identity}"       -keyout "$temp/$identity.key" -out "$temp/$identity.crt" >/dev/null 2>&1; then
      echo "Could not generate the local RSA keypair." >&2
      exit 1
    fi
    chmod 0644 "$temp/$identity.crt"
  done
  postgres_password=$(openssl rand -hex 32)
  zitadel_db_password=$(openssl rand -hex 32)
  openfga_db_password=$(openssl rand -hex 32)
  zitadel_masterkey=$(openssl rand -hex 16)
  zitadel_admin_password=$(openssl rand -hex 24)
  login_cookie_secret=$(openssl rand -hex 32)
  openfga_key=$(openssl rand -hex 32)
  {
    printf 'HEIMDALL_LOCAL_UID=%s\nHEIMDALL_LOCAL_GID=%s\n' "$(id -u)" "$(id -g)"
    printf 'HEIMDALL_POSTGRES_ADMIN_PASSWORD=%s\n' "$postgres_password"
    printf 'HEIMDALL_ZITADEL_DB_PASSWORD=%s\n' "$zitadel_db_password"
    printf 'HEIMDALL_OPENFGA_DB_PASSWORD=%s\n' "$openfga_db_password"
    printf 'HEIMDALL_ZITADEL_MASTERKEY=%s\n' "$zitadel_masterkey"
    printf 'HEIMDALL_ZITADEL_ADMIN_PASSWORD=Dev-Aa1!%s\n' "$zitadel_admin_password"
    printf 'HEIMDALL_ZITADEL_LOGIN_COOKIE_SECRET=%s\n' "$login_cookie_secret"
    printf 'HEIMDALL_OPENFGA_KEY=%s\n' "$openfga_key"
  } > "$temp/stack.env"
  mv "$temp" secrets
fi
for filename in stack.env login.key login.crt fixture-admin.key fixture-admin.crt; do
  if [ ! -s "secrets/$filename" ]; then
    echo "Restore the missing local secret file before restarting." >&2
    exit 1
  fi
done
if [ ! -e .env ] && [ ! -L .env ]; then
  ln -s secrets/stack.env .env
elif [ ! .env -ef secrets/stack.env ]; then
  echo "Expected .env to refer to secrets/stack.env." >&2
  exit 1
fi
