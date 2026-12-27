"""Reproducible Go proxy and operator archives from a clean, committed SDK."""
import gzip
import json
import os
from pathlib import Path
import subprocess
import sys
from tarfile import TarFile, TarInfo
from zipfile import ZipFile, ZipInfo

ROOT = Path(__file__).resolve().parents[2]
MODULE = "github.com/techsavvyash/heimdall/sdk/go"


def files(prefix):
    names = subprocess.check_output(
        ["git", "ls-files", "-z", "--", prefix], cwd=ROOT
    ).decode().split("\0")
    for name in sorted(filter(None, names)):
        path = ROOT / name
        if path.is_symlink() or not path.is_file():
            raise ValueError("Expected regular tracked files")
        yield path


def add(archive, path, name, executable=False):
    info = TarInfo(name)
    info.size = path.stat().st_size
    info.mode = 0o755 if executable else 0o644
    with path.open("rb") as source:
        archive.addfile(info, source)


def bundle(dest):
    go = ROOT / "sdk/go"
    version = "v" + json.loads((ROOT / "sdk/typescript/package.json").read_bytes())["version"]
    if (go / "go.mod").read_text().splitlines()[0] != "module " + MODULE:
        raise ValueError("Unexpected module root")
    with ZipFile(dest / f"heimdall-go-{version}.zip", "x") as archive:
        for path in files("sdk/go"):
            relative = path.relative_to(go).as_posix()
            if relative.endswith("/go.mod"):
                raise ValueError("Unaccounted nested module")
            # Set a stable timestamp rather than including checkout times.
            archive.writestr(ZipInfo(f"{MODULE}@{version}/{relative}"), path.read_bytes())
    env = dict(os.environ, GOWORK="off", CGO_ENABLED="0")
    platform = "-".join(subprocess.check_output(
        ["go", "env", "GOOS", "GOARCH"], cwd=go, env=env, text=True
    ).splitlines())
    target = dest / f"heimdall-cli-{version}-{platform}.tar.gz"
    with target.open("xb") as raw, gzip.GzipFile(filename="", mode="wb", fileobj=raw, mtime=0) as compressed, TarFile(fileobj=compressed, mode="w") as archive:
        for tool in ("heimdall-keys", "heimdall-migrate"):
            binary = dest / tool
            try:
                subprocess.run(
                    ["go", "build", "-mod=readonly", "-trimpath", "-buildvcs=false",
                     "-ldflags=-buildid=", "-o", str(binary), "./cmd/" + tool],
                    cwd=go, env=env, check=True
                )
                if subprocess.check_output([binary, "--version"], text=True) != version[1:] + "\n":
                    raise ValueError("Unexpected command version")
                add(archive, binary, "bin/" + tool, True)
            finally:
                binary.unlink(missing_ok=True)
        for path in files("contracts/persistence"):
            add(archive, path, path.relative_to(ROOT).as_posix())


def compare(ts, go, cli):
    """Check SDK binaries built on the runner and inputs used by the probes."""
    manifest = json.loads((ROOT / "sdk/typescript/package.json").read_bytes())
    prefix = f"{MODULE}@v{manifest['version']}/"
    expected = {prefix + p.relative_to(ROOT / "sdk/go").as_posix(): p for p in files("sdk/go")}
    with ZipFile(go) as archive:
        if sorted(archive.namelist()) != sorted(expected):
            raise ValueError("Unexpected Go module contents")
        for name, path in expected.items():
            if archive.read(name) != path.read_bytes():
                raise ValueError("Go source mismatch " + name)
    dist = ROOT / "sdk/typescript/dist"
    compiled = {"package/dist/" + p.relative_to(dist).as_posix(): p for p in dist.rglob("*") if p.is_file()}
    if not compiled or "package/dist/index.js" not in compiled:
        raise ValueError("SDK build missing")
    with TarFile.open(ts, "r:gz") as archive:
        actual = [m.name for m in archive if m.name.startswith("package/dist/")]
        if sorted(actual) != sorted(compiled):
            raise ValueError("Unexpected TypeScript bundle contents")
        metadata = json.load(archive.extractfile("package/package.json"))
        for field in ("name", "version", "exports", "dependencies", "peerDependencies", "peerDependenciesMeta", "bin"):
            if metadata.get(field) != manifest.get(field):
                raise ValueError("SDK metadata mismatch " + field)
        for name, path in compiled.items():
            if archive.extractfile(name).read() != path.read_bytes():
                raise ValueError("TypeScript build mismatch " + name)
    schema = {p.relative_to(ROOT).as_posix(): p for p in files("contracts/persistence")}
    with TarFile.open(cli, "r:gz") as archive:
        if sorted(archive.getnames()) != sorted([*schema, "bin/heimdall-migrate", "bin/heimdall-keys"]):
            raise ValueError("Unexpected operator bundle contents")
        for name, path in schema.items():
            if archive.extractfile(name).read() != path.read_bytes():
                raise ValueError("Schema mismatch " + name)


if __name__ == "__main__":
    if len(sys.argv) == 5 and sys.argv[1] == "--compare":
        compare(*sys.argv[2:])
    elif len(sys.argv) == 2:
        bundle(Path(sys.argv[1]).resolve())
    else:
        raise SystemExit("Expected DESTINATION or --compare TYPESCRIPT GO CLI")
