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


if __name__ == "__main__":
    bundle(Path(sys.argv[1]).resolve())
