"""Pause at the host boundary in a disposable copy. Never patch the shipped plugin."""

import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

root = Path(__file__).resolve().parents[1]
anchor = "return sessions.remove({ sessionID: c.childID })"
barrier = """if (process.env.HOME !== '/lab/home' || existsSync('/home')) throw Error('lab only')
          writeFileSync('/lab/last', c.childID, {flag:'wx'})
          const start=performance.now()
          while(!existsSync('/lab/proceed')) {
            if(performance.now()-start > 7000) throw Error('barrier timeout')
            await Bun.sleep(5)
          }
          """

with tempfile.TemporaryDirectory() as tmp:
    target = Path(tmp)
    shutil.copytree(root / "src", target / "src")
    shutil.copyfile(root / "package.json", target / "package.json")
    (target / "tests").mkdir()
    shutil.copyfile(root / "tests/host.py", target / "tests/host.py")
    execution = target / "src/execution.ts"
    source = execution.read_text()
    if source.count(anchor) != 1:
        sys.exit("expected exactly one removal boundary")
    source = source.replace(
        anchor, "return (async () => {\n" + barrier + anchor + "\n})()"
    )
    execution.write_text("import {existsSync,writeFileSync} from 'node:fs'\n" + source)
    sandbox = (root / "tests/sandbox.py").read_text()
    start = sandbox.index("        recycle_checks(lab)")
    end = sandbox.index("    except Exception:", start)
    probe = (root / "tests/race_probe.py").read_text()
    (target / "tests/sandbox.py").write_text(
        probe
        + "\n"
        + sandbox[:start]
        + "        return race_probe(lab, FakeModel, check)\n"
        + sandbox[end:]
    )
    subprocess.run(
        [sys.executable, "-IB", "tests/host.py", *sys.argv[1:]],
        cwd=target,
        timeout=200,
        check=True,
    )
