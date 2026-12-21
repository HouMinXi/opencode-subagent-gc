"""Run Bun with a disposable home and a read-only source tree on Linux."""

import os
import shutil
import subprocess
import sys
from pathlib import Path

root = Path(__file__).resolve().parents[1]
bun = Path(shutil.which("bun") or sys.exit("bun not on PATH")).resolve()
args = [
    "bwrap",
    "--unshare-all",
    "--die-with-parent",
    "--new-session",
    "--ro-bind",
    "/usr",
    "/usr",
    "--symlink",
    "usr/lib",
    "/lib",
    "--symlink",
    "usr/lib64",
    "/lib64",
    "--dev",
    "/dev",
    "--proc",
    "/proc",
    "--tmpfs",
    "/tmp",
    "--perms",
    "0700",
    "--dir",
    "/lab",
    "--dir",
    "/lab/work",
    "--ro-bind",
    str(bun),
    "/bin/bun",
    "--clearenv",
    "--setenv",
    "HOME",
    "/lab/home",
    "--setenv",
    "PATH",
    "/bin:/usr/bin",
]
for name in ("tests", "src", "tsconfig.json", "package.json"):
    if (root / name).exists():
        args += ["--ro-bind", str(root / name), "/repo/" + name]
args += ["--chdir", "/repo", "--", "/bin/bun", *(sys.argv[1:] or ["test"])]
os.umask(0o077)
sys.exit(
    subprocess.run(
        args, env={"PATH": "/usr/bin:/bin"}, timeout=90, check=False
    ).returncode
)
