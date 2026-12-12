#!/bin/sh
set -eu

psql --no-psqlrc --set=ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<'SQL'
\getenv zitadel_password ZITADEL_DB_PASSWORD
\getenv openfga_password OPENFGA_DB_PASSWORD

CREATE ROLE zitadel LOGIN PASSWORD :'zitadel_password';
CREATE ROLE openfga LOGIN PASSWORD :'openfga_password';

CREATE DATABASE zitadel OWNER zitadel;
CREATE DATABASE openfga OWNER openfga;

REVOKE CONNECT ON DATABASE zitadel FROM PUBLIC;
REVOKE CONNECT ON DATABASE openfga FROM PUBLIC;
SQL
