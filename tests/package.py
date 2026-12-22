"""Check a local, offline npm tarball against the tracked runtime inputs."""

import hashlib
import json
import os
import subprocess
import sys
import tarfile
from pathlib import Path


def main():
    root = Path(__file__).resolve().parents[1]
    out = Path(sys.argv[1]).resolve()
    out.mkdir(mode=0o700, exist_ok=False)
    env = {"PATH": os.environ["PATH"], "HOME": str(out), "npm_config_userconfig": "/dev/null"}
    info = json.loads((root / "package.json").read_bytes())
    expected = {"package.json", "README.md", "LICENSE", "THIRD_PARTY_NOTICES.md"}
    expected.update(str(f.relative_to(root)) for f in (root / "src").glob("*.ts"))
    if info.get("private") or info.get("license") != "MIT" or info.get("scripts"):
        sys.exit("not a public MIT package without lifecycle scripts")
    files = info["files"]
    if set(files) != expected - {"package.json"} or len(files) != len(set(files)):
        sys.exit("manifest mismatch")
    cmd = ["npm", "pack", "--json", "--ignore-scripts", "--offline", "--pack-destination", str(out)]
    for args in [["--dry-run"], []]:
        result = subprocess.run(cmd + args, cwd=root, env=env, capture_output=True, timeout=30, check=True)
        package, = json.loads(result.stdout)
        if sorted(f["path"] for f in package["files"]) != sorted(expected):
            sys.exit("npm included missing or unexpected files")
    name = f"opencode-subagent-gc-{info['version']}.tgz"
    archive = out / name
    manifest = []
    with tarfile.open(archive, "r:gz") as tf:
        if sorted(tf.getnames()) != sorted("package/" + f for f in expected):
            sys.exit("tar member mismatch")
        for item in sorted(tf.getmembers(), key=lambda i: i.name):
            rel = item.name.removeprefix("package/")
            source = root / rel
            if not item.isfile() or source.is_symlink():
                sys.exit("regular files required")
            raw = tf.extractfile(item).read()
            if raw != source.read_bytes():
                sys.exit(f"content mismatch: {rel}")
            manifest.append(f"{hashlib.sha256(raw).hexdigest()}  {rel}\n")
        tf.extractall(out, filter="data")
    (out / "files.sha256").write_text("".join(manifest))
    digest = hashlib.sha256(archive.read_bytes()).hexdigest()
    (out / "archive.sha256").write_text(f"{digest}  {name}\n")
    print(name, len(expected), "files", digest)


if __name__ == "__main__":
    main()
