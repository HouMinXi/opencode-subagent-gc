"""Run the offline OpenCode integration probe inside a bwrap sandbox."""

import argparse
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path


def default_cli():
    root = Path.home() / ".local/share/rune-opencode.stable/cli"
    matches = sorted(root.glob("2.6.[67]-*/opencode-cli"))
    return matches[-1] if matches else None


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("cli", nargs="?", help="path to opencode-cli 2.6.6 or 2.6.7")
    parser.add_argument("--keep", action="store_true", help="keep the run directory")
    parser.add_argument("--auto", action="store_true", help="also wait for a real automatic sweep")
    parser.add_argument("--package", type=Path, help="test the extracted package instead of the source tree")
    args = parser.parse_args()

    os.umask(0o077)
    repo = Path(__file__).resolve().parent.parent
    cli = Path(args.cli).resolve() if args.cli else default_cli()
    package = args.package.resolve(strict=True) if args.package else repo
    plugin = package / "src/server.ts"
    sandbox = Path(__file__).resolve().parent / "sandbox.py"

    if cli is None or not cli.is_file():
        print("missing opencode-cli 2.6.6 or 2.6.7; pass its path as the first argument", file=sys.stderr)
        return 2
    if not plugin.is_file():
        print(f"missing plugin entry: {plugin}", file=sys.stderr)
        return 2
    if not sandbox.is_file():
        print(f"missing sandbox script: {sandbox}", file=sys.stderr)
        return 2

    src_dir = plugin.parent
    run = Path(tempfile.mkdtemp(prefix="gc-host-"))
    os.chmod(run, 0o700)
    log_path = run / "host.log"
    if args.auto:
        (run / "auto-test").touch(mode=0o600, exist_ok=False)
    print(f"run={run}", flush=True)
    print(f"cli={cli}", flush=True)
    print(f"plugin={plugin}", flush=True)

    # OpenCode 2.6.6 loads configured local plugins from a package directory.
    # Mount the worktree src as /opt/src and expose it through /opt/package.json.
    pkg = package / "package.json"

    bwrap = [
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
        "--symlink",
        "usr/bin",
        "/bin",
        "--dev",
        "/dev",
        "--proc",
        "/proc",
        "--tmpfs",
        "/tmp",
        "--dir",
        "/etc",
        "--ro-bind",
        "/etc/passwd",
        "/etc/passwd",
        "--ro-bind",
        "/etc/hosts",
        "/etc/hosts",
        "--ro-bind",
        str(cli),
        "/opt/oc",
        "--ro-bind",
        str(src_dir),
        "/opt/src",
        "--ro-bind",
        str(pkg),
        "/opt/package.json",
        "--ro-bind",
        str(sandbox),
        "/sandbox.py",
        "--bind",
        str(run),
        "/lab",
        "--chdir",
        "/lab",
        "--clearenv",
        "--setenv",
        "HOME",
        "/lab/home",
        "--setenv",
        "PATH",
        "/usr/bin:/bin",
        "--setenv",
        "LANG",
        "C.UTF-8",
        "--setenv",
        "LAB_KEY",
        "synthetic",
        "--",
        "/usr/bin/python3",
        "-u",
        "/sandbox.py",
    ]
    try:
        proc = subprocess.run(
            bwrap,
            env={"PATH": "/usr/bin:/bin"},
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            check=False,
            timeout=540 if args.auto else 180,
        )
        log_path.write_text(proc.stdout + f"rc={proc.returncode}\n")
        print(proc.stdout)
        return proc.returncode
    finally:
        if args.keep:
            print(f"kept={run}", flush=True)
        else:
            shutil.rmtree(run)


if __name__ == "__main__":
    sys.exit(main())
