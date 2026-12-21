"""Check that the late-notice and subscription regressions actually fail."""

import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

root = Path(__file__).resolve().parents[1]
cases = [
    ("reader.ts", r"pending\.add\(id\)", "void id", "reader", "independent vetoes")
]
for event in ("model.selected", "agent.selected", "permissions"):
    cases.append(
        (
            "runtime.ts",
            rf"""["']{re.escape(event)}["'],""",
            "",
            "runtime",
            "live estimates",
        )
    )
for source, pattern, replacement, suite, target in cases:
    with tempfile.TemporaryDirectory() as temp:
        lab = Path(temp)
        shutil.copytree(root / "src", lab / "src")
        (lab / "tests").mkdir()
        for file in ["unit.py", "fixture.ts", f"{suite}.test.ts"]:
            shutil.copyfile(root / "tests" / file, lab / "tests" / file)
        path = lab / "src" / source
        text, n = re.subn(pattern, replacement, path.read_text())
        if n != 1:
            sys.exit(f"expected one withdrawal point: {pattern}: {n}")
        path.write_text(text)
        result = subprocess.run(
            [sys.executable, "tests/unit.py", "test", "-t", target],
            cwd=lab,
            env={"PATH": os.environ["PATH"]},
            capture_output=True,
            timeout=30,
            check=False,
            text=True,
        )
        log = result.stdout + result.stderr
        print(pattern, "rc=", result.returncode, log, flush=True)
        if (
            result.returncode != 1
            or "(fail) " + target not in log
            or "1 fail" not in log
        ):
            sys.exit("withdrawal did not trip expected oracle")
