"""Rehearse the contract gate against the tagged v0.5 CLI on disposable PostgreSQL."""

import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import tempfile
import time
import uuid


ROOT = Path(__file__).resolve().parents[2]
BASELINE = "sdk/go/v0.5.0"
BASELINE_COMMIT = "36dba669272e89ffd5567bc8ae6644606140c6ad"
PG18 = "postgres:18.6-bookworm@sha256:f1ea2a1a4fb7b68d4836be1fdcb8a6466a89b072158bf9d97663600538c294c5"
PG17 = json.loads((ROOT / "deploy/verification/versions.json").read_text())["postgres"]["image"]
IMAGE = os.environ.get("HEIMDALL_PROBE_POSTGRES_IMAGE", PG18)
MIGRATION = ROOT / "contracts/persistence/v06"


def run(args, *, cwd=ROOT, **options):
    return subprocess.run(args, cwd=cwd, timeout=120, check=True, **options)


def prove(name, port, password, work):
    url = f"postgres://postgres:{password}@127.0.0.1:{port}/postgres?sslmode=disable"

    def sql(statement, *, failure=None):
        result = subprocess.run(
            ["docker", "exec", "-i", name, "psql", "-X", "-U", "postgres", "-d", "postgres",
             "-v", "ON_ERROR_STOP=1", "-Atq"],
            input=statement, text=True, capture_output=True, timeout=45,
        )
        if failure is None:
            assert result.returncode == 0, f"SQL proof failed: {result.stderr}"
        else:
            assert result.returncode != 0 and failure in result.stderr, "unexpected SQL result"
        return result.stdout.strip()

    catalog = json.loads((MIGRATION / "catalog.json").read_text())
    migration, = catalog["migrations"]
    assert catalog["formatVersion"] == 1
    assert catalog["baseline"] == {"release": BASELINE, "databaseVersion": 5}
    assert migration["version"] == 1 and migration["path"] == "0001.sql"
    source = (MIGRATION / migration["path"]).read_bytes()
    checksum = hashlib.sha256(source).hexdigest()
    assert checksum == migration["checksum"]
    assert b"\r" not in source
    stage = source.decode() + f"INSERT INTO heimdall_v06.migrations VALUES (1, '{checksum}');"

    actual = run(["git", "rev-parse", BASELINE + "^{}"], capture_output=True, text=True).stdout.strip()
    assert actual == BASELINE_COMMIT, "Unexpected baseline tag"
    archive = run(["git", "archive", BASELINE_COMMIT, "sdk/go", "contracts/persistence"], capture_output=True).stdout
    run(["tar", "-xf", "-"], cwd=work, input=archive)
    binary = work / "baseline-migrate"
    run(["go", "build", "-o", str(binary), "./cmd/heimdall-migrate"], cwd=work / "sdk/go")
    baseline_sql = work / "contracts/persistence/session"
    directory = ["--writers-drained", "--sql-directory", str(baseline_sql)]
    drained = ["--writers-drained"]

    def cli(*args, unavailable=False):
        result = subprocess.run(
            [str(binary), *args], env=dict(os.environ, HEIMDALL_MIGRATION_DATABASE_URL=url),
            capture_output=True, text=True, timeout=50,
        )
        if unavailable:
            assert result.returncode == 1 and "unavailable" in result.stderr, "baseline unexpectedly ready"
        else:
            assert result.returncode == 0, f"tagged CLI failed at {args[0]}"
        return result.stdout

    cli("--initialize-session-schema", "--sql", str(baseline_sql / "0001.sql"))
    missing = "SELECT to_regnamespace('heimdall_v06') IS NULL"
    sql("BEGIN; " + stage + "COMMIT;", failure="v0.6 staging requires the pinned v0.5 baseline")
    assert sql(missing) == "t"
    for operation, flags in (
        ("prepare-audit-upgrade", directory),
        ("backfill-audit-upgrade", drained),
        ("activate-audit-upgrade", drained),
        ("prepare-capacity-upgrade", [*directory, "--capacity-events", "100",
                                      "--capacity-bytes", "150000000", "--capacity-deliveries", "3200"]),
        ("backfill-capacity-upgrade", drained),
        ("backfill-capacity-upgrade", drained),
        ("activate-capacity-upgrade", drained),
        ("prepare-retention-upgrade", [*directory, "--retention-rows", "10000", "--retention-bytes", "81920000"]),
        ("backfill-retention-upgrade", drained),
        ("backfill-retention-upgrade", drained),
        ("activate-retention-upgrade", drained),
        ("prepare-hold-release-upgrade", directory),
        ("activate-hold-release-upgrade", drained),
    ):
        cli("--" + operation, *flags)
    assert "audit schema v5 ready" in cli("--status", "audit-v5")

    # Synthetic storage records exercise the unchanged v0.5 namespaces.
    sql("""
        INSERT INTO heimdall.records
            (product_id, environment, kind, key_hash, key_id, envelope, expires_at)
        VALUES
            ('ledger', 'test', 'session', decode(repeat('01', 32), 'hex'), 'test-key', 'synthetic-a', 9007199254740991),
            ('ledger', 'production', 'session', decode(repeat('01', 32), 'hex'), 'test-key', 'synthetic-b', 9007199254740991),
            ('support', 'test', 'login', decode(repeat('01', 32), 'hex'), 'test-key', 'synthetic-c', 9007199254740991)
    """)
    fingerprint = """
        SELECT md5(jsonb_agg(to_jsonb(r) ORDER BY product_id, environment, kind)::text)
        FROM heimdall.records r
    """
    original_records = sql(fingerprint)
    assert re.fullmatch("[a-f0-9]{32}", original_records)

    sql("BEGIN; UPDATE heimdall.migrations SET checksum=repeat('0',64) WHERE version=5; "
        + stage + "COMMIT;", failure="v0.6 staging requires the pinned v0.5 baseline")
    assert sql(missing) == "t"
    sql("BEGIN; " + stage + "SELECT 1/0; COMMIT;", failure="division by zero")
    assert sql(missing) == "t"
    assert "audit schema v5 ready" in cli("--status", "audit-v5")

    sql("BEGIN; " + stage + "COMMIT;")
    sql("BEGIN; " + stage + "COMMIT;", failure="already exists")
    assert "audit schema v5 ready" in cli("--status", "audit-v5")
    assert sql(fingerprint) == original_records
    assert sql("SELECT state FROM heimdall_v06.schema_metadata") == "staged"

    def probe(reader=6, writer=6, pin=checksum):
        return f"SELECT heimdall_v06.ready('{pin}', {reader}, {writer});"

    assert sql(probe()) == "f"
    assert sql("BEGIN; UPDATE heimdall_v06.schema_metadata SET state='ready'; " + probe() + "ROLLBACK;") == "f"

    def sdks(ready):
        env = dict(os.environ, HEIMDALL_TEST_V06_DATABASE_URL=url, HEIMDALL_TEST_V06_READY=str(int(ready)))
        run(
            ["pnpm", "--filter", "@techsavvyash/heimdall-sdk", "exec", "vitest", "run",
             "test/v06-postgres-readiness.test.ts"], env=env,
        )
        run(
            ["go", "test", "-race", "-count=1", "./internal/postgres", "-run", "^TestV06Readiness"],
            cwd=ROOT / "sdk/go", env=env,
        )

    sdks(False)

    # Rehearsal only: publish hypothetical cutover metadata on this isolated
    # database. No product profile or compatibility bypass is configured.
    marker = f"""
        UPDATE heimdall.schema_metadata
        SET database_version=6, reader_min=6, reader_max=6, writer_min=6, writer_max=6;
        INSERT INTO heimdall.migrations(version, checksum) VALUES(6, '{checksum}');
    """
    assert sql("BEGIN; " + marker + probe() + "ROLLBACK;") == "f"
    sql("BEGIN; SELECT pg_advisory_xact_lock(74162401); " + marker
        + "UPDATE heimdall_v06.schema_metadata SET state='ready'; COMMIT;")
    assert sql(probe()) == "t"
    cli("--status", "audit-v5", unavailable=True)
    assert sql(fingerprint) == original_records
    sdks(True)

    for reader, writer in ((5, 6), (6, 5), (7, 6), (6, 7), ("NULL", 6), (6, "NULL")):
        assert sql(probe(reader, writer)) == "f"
    assert sql(probe(pin="0" * 64)) == "f"
    assert sql("BEGIN READ ONLY; " + probe() + "ROLLBACK;") == "f"
    for drift in (
        "UPDATE heimdall.migrations SET checksum=repeat('0', 64) WHERE version=5;",
        "UPDATE heimdall.migrations SET checksum=repeat('0', 64) WHERE version=6;",
        "DELETE FROM heimdall_v06.migrations;",
        "UPDATE heimdall.schema_metadata SET reader_min=5;",
        "UPDATE heimdall.schema_metadata SET writer_min=5;",
        "UPDATE heimdall.schema_metadata SET state='migrating';",
    ):
        assert sql("BEGIN; " + drift + probe() + "ROLLBACK;") == "f"

    sql("""
        CREATE ROLE v06_probe_reader NOLOGIN;
        GRANT USAGE ON SCHEMA heimdall, heimdall_v06 TO v06_probe_reader;
        GRANT SELECT ON heimdall.migrations, heimdall.schema_metadata,
            heimdall_v06.migrations, heimdall_v06.schema_metadata TO v06_probe_reader;
        GRANT EXECUTE ON FUNCTION heimdall_v06.source_history_matches(),
            heimdall_v06.ready(text, integer, integer) TO v06_probe_reader;
    """)
    assert sql("SET ROLE v06_probe_reader; " + probe()) == "t"
    sql("SET ROLE v06_probe_reader; UPDATE heimdall_v06.schema_metadata SET state='staged';",
        failure="permission denied")
    sql("SET ROLE v06_probe_reader; DELETE FROM heimdall.migrations WHERE version=6;",
        failure="permission denied")
    return sql("SHOW server_version;"), checksum


def main():
    if not __debug__:
        raise RuntimeError("assertions must be enabled")
    assert IMAGE in (PG17, PG18), "Use a pinned PostgreSQL image"
    name = "heimdall-v06-contract-" + uuid.uuid4().hex
    password = secrets.token_hex(24)
    started = False
    try:
        run(
            ["docker", "run", "--detach", "--name", name, "-e", "POSTGRES_PASSWORD",
             "-e", "PGDATA=/var/lib/postgresql/heimdall", "--tmpfs", "/var/lib/postgresql:rw,size=256m", "-p", "127.0.0.1::5432", IMAGE],
            stdout=subprocess.DEVNULL, env=dict(os.environ, POSTGRES_PASSWORD=password),
        )
        started = True
        for _ in range(60):
            result = subprocess.run(
                ["docker", "exec", name, "pg_isready", "-h", "127.0.0.1", "-U", "postgres"],
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5,
            )
            if result.returncode == 0:
                break
            time.sleep(0.5)
        else:
            raise RuntimeError("disposable PostgreSQL did not start")
        port = run(["docker", "port", name, "5432/tcp"], text=True, capture_output=True).stdout.strip().split(":")[-1]
        with tempfile.TemporaryDirectory(prefix="heimdall-v06-tagged-") as directory:
            version, checksum = prove(name, port, password, Path(directory))
        print(json.dumps({"result": "passed", "postgres": version, "baseline": BASELINE,
                          "migrationSha256": checksum,
                          "checks": ["tagged audit v5 upgrade", "pinned additive staging", "transactional rollback",
                                     "v0.5 records unchanged", "TS and Go cutover readiness",
                                     "legacy CLI refused cutover", "protocol, ledger and primary checks",
                                     "readiness role read-only metadata"]}))
    finally:
        if started:
            run(["docker", "rm", "--force", "--volumes", name], stdout=subprocess.DEVNULL)


if __name__ == "__main__":
    main()
