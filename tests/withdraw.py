"""Withdraw one guard at a time and require its focused regression to fail."""

import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

root = Path(__file__).resolve().parents[1]
schedule = "automatic sweeps use fresh approval"
stats = "guarded execution, concurrent"
tail = "incomplete tail cannot request"
plan = "page and final check use ordered id lookups"
upgrade = "hot upgrades isolate preview workers"
cases = [
    ("execution", "'opencode-subagent-gc.totals.v1'", "import.meta.path", "upgrade", upgrade),
    ("execution", "counts.sent += summary.sent", "counts.sent += summary.confirmed", "execution", stats),
    ("execution", "sessions ? (totals.get(directory) ?? null) : null", "totals.get(directory) ?? null", "execution", stats),
    ("execution", "totals.size > 64", "totals.size > 65", "execution", "process totals retain"),
    ("execution", "totals.delete(directory)", "void 0", "execution", "process totals retain"),
    (
        "execution",
        "if (hasPending()) return blank(mode, 'blocked', 'pending')",
        "if (hasPending()) { record(directory, blank(mode, 'blocked', 'pending')); return blank(mode, 'blocked', 'pending') }",
        "execution",
        stats,
    ),
    ("server", "const path = import.meta.path", "const path = 'shared'", "upgrade", upgrade),
    ("server", "const path = import.meta.path", "const path = import.meta.path + directory", "upgrade", upgrade),
    ("server", "pools.delete(path)", "false", "upgrade", upgrade),
    ("server", "pools.delete(path)", "pools.clear()", "upgrade", upgrade),
    ("runtime", "if (!this.scopes.size) this.onIdle?.()", "this.onIdle?.()", "runtime", "expired reads quarantine"),
    ("runtime", "if (this.worker) return this.stop()", "this.onIdle?.(); if (this.worker) return this.stop()", "runtime", "expired reads quarantine"),
    ("execution", "'opencode-subagent-gc.executing.v1'", "import.meta.path", "upgrade", upgrade),
    ("execution", "'opencode-subagent-gc.executing.v1'", "import.meta.path", "scheduling", schedule),
    ("execution", "if (lock.held) return", "if (false) return", "upgrade", upgrade),
    (
        "server",
        "ctx.app.version === '2.6.7'",
        "false",
        "runtime",
        "only tested host versions",
    ),
    (
        "server",
        "ctx.app.version === '2.6.7'",
        "true",
        "runtime",
        "only tested host versions",
    ),
    (
        "reader",
        "if (!previews.has(db)) return",
        "",
        "history",
        "preview bypasses reuse",
    ),
    (
        "reader",
        "req.ids || !Number.isSafeInteger(now)",
        "!Number.isSafeInteger(now)",
        "history",
        "preview bypasses reuse",
    ),
    (
        "reader",
        "req.ids || !Number.isSafeInteger(now)",
        "req.ids",
        "history",
        "preview bypasses reuse",
    ),
    (
        "reader",
        "req.directory === prev.directory",
        "true",
        "history",
        "switching directories resets",
    ),
    (
        "reader",
        "Buffer.byteLength(n.evidence ?? '')",
        "(n.evidence ?? '').length",
        "history",
        "rechecks read fresh headers",
    ),
    ("reader", "preview.remaining > 0", "true", "history", "preview continues beyond"),
    (
        "reader",
        "preview.parents.size < 64",
        "true",
        "history",
        "preview retains at most",
    ),
    (
        "reader",
        "version === prev.version",
        "true",
        "history",
        "a committed edit at the same sequence",
    ),
    (
        "reader",
        "now >= prev.now",
        "true",
        "history",
        "preview boundaries do not consume",
    ),
    (
        "reader",
        "if (prefix) yield* prefix.reports",
        "if (false) yield* prefix.reports",
        "history",
        "preview reuses the same parent",
    ),
    ("reader", "metrics.historyRows++", "metrics.historyRows += 2", "execution", stats),
    (
        "non-report",
        "text === LENGTH_TEXT",
        "text.startsWith(LENGTH_TEXT)",
        "notice",
        "output limit continuation notice",
    ),
    (
        "non-report",
        "256 * 1024",
        "257 * 1024",
        "notice",
        "large instruction messages require",
    ),
    ("sweep", "!row.noticeHold &&", "", "measure", "conflicting busy and candidate"),
    (
        "sweep",
        "metrics.noticeHolds++",
        "metrics.noticeHolds += 2",
        "measure",
        "skip categories partition",
    ),
    (
        "rpc",
        "Number(last.noticeHolds) <= Number(last.ineligible)",
        "true",
        "execution",
        stats,
    ),
    ("reader", "+c.workspace_id is null", "c.workspace_id is null", "plan", plan),
    (
        "reader",
        "ancestor a cross join session_v2 s",
        "session_v2 s join ancestor a",
        "plan",
        plan,
    ),
    (
        "reader",
        "+c.workspace_id is null",
        "1",
        "paging",
        "indexed pages exclude foreign rows",
    ),
    (
        "reader",
        "s.workspace_id is null",
        "1",
        "paging",
        "indexed recheck rejects changes",
    ),
    ("reader", "pending.add(id)", "void id", "reader", "independent vetoes"),
    *[
        ("runtime", f"'{event}',", "", "runtime", "live estimates")
        for event in ("model.selected", "agent.selected", "permissions")
    ],
    (
        "reader",
        "earlyAncestors: true",
        "earlyAncestors: false",
        "early",
        "ancestor busy spans",
    ),
    (
        "reader",
        "if (ancestorBusy(db, found.row.parent)) return 'skip'",
        "",
        "early",
        "preview and final recheck",
    ),
    (
        "sweep",
        "metrics.ancestorBusy++",
        "metrics.ineligible++",
        "measure",
        "skip categories partition",
    ),
    (
        "sweep",
        "rows.slice(index + 1).some(hasCandidate)",
        "true",
        "measure",
        "auto cap sets backlog",
    ),
    ("sweep", "validCandidate(row.candidate) &&", "", "measure", tail),
    (
        "sweep",
        "metrics[key] += Math.round(now() - started)",
        "metrics[key] += 2 * Math.round(now() - started)",
        "measure",
        "stage clocks",
    ),
    ("policy", "c.noticeAt >= 0 &&", "", "measure", tail),
    ("policy", "Number.isSafeInteger(c.noticeAt) &&", "", "measure", tail),
    ("policy", "terminalNotices.has(c.noticeState)", "true", "measure", tail),
    (
        "policy",
        "row.outcome !== terminal.outcome",
        "false",
        "policy",
        "terminal x delivery",
    ),
    ("rpc", "s.mode !== 'preview' &&", "", "execution", stats),
    (
        "rpc",
        "['idle', 'stopped', 'blocked'].includes(s.state) &&",
        "",
        "execution",
        stats,
    ),
    (
        "rpc",
        "reasons.reduce((n, k) => n + Number(last[k]), 0) === s.skipped",
        "true",
        "execution",
        stats,
    ),
    (
        "permit",
        "value.pace !== 'adaptive'",
        "false",
        "permit",
        "adaptive pace is a strict",
    ),
    (
        "cadence",
        "elapsedMs >= 1000",
        "elapsedMs > 1000",
        "cadence",
        "overload, invalid signals",
    ),
    ("cadence", "summary.more &&", "", "cadence", "fast only"),
    (
        "cadence",
        "if (now < lastEnd) return interval",
        "return 0",
        "cadence",
        "autoWait first run",
    ),
    (
        "execution",
        "setTimeout(fire, ms + 1)",
        "setTimeout(fire, ms)",
        "scheduling",
        "default clock rounds",
    ),
    ("execution", "now: () => time.now()", "now: time.now", "scheduling", schedule),
    (
        "execution",
        "if (fast && lag >= lagLimitMs)",
        "if (false)",
        "scheduling",
        schedule,
    ),
    ("execution", "auth.stamp !== fastStamp", "false", "scheduling", schedule),
    ("execution", "previous !== lock.lastEnd", "false", "scheduling", schedule),
    (
        "execution",
        "generation !== revision || previous",
        "previous",
        "scheduling",
        schedule,
    ),
    (
        "execution",
        "autoWait(lock.lastEnd, now, fast) > 0",
        "false",
        "scheduling",
        schedule,
    ),
    ("execution", "Math.round(time.now() - started)", "0", "scheduling", schedule),
    (
        "execution",
        "stats.last && permit()?.stamp === auth.stamp",
        "stats.last",
        "scheduling",
        schedule,
    ),
]


def check(lab, target, expected):
    result = subprocess.run(
        [sys.executable, "tests/unit.py", "test", "-t", "^" + re.escape(target)],
        cwd=lab,
        env={"PATH": os.environ["PATH"]},
        capture_output=True,
        timeout=30,
        check=False,
        text=True,
    )
    log = result.stdout + result.stderr
    print("rc=", result.returncode, log, flush=True)
    verdict = "fail" if expected else "pass"
    if (
        result.returncode != expected
        or f"({verdict}) {target}" not in log
        or not re.search(r"^Ran 1 test across 1 file\.", log, re.MULTILINE)
        or not re.search(rf"^\s*{expected} fail$", log, re.MULTILINE)
    ):
        sys.exit(f"expected one {verdict} for {target}")
    if expected:
        if target == "live estimates":
            assertion = "error: condition not met" in log
        else:
            assertion = re.search(
                r"^(?:[-+] )?(?:Expected|Received)(?:[: ]|$)", log, re.MULTILINE
            )
        if not assertion:
            sys.exit(f"missing behavioral assertion for {target}")


controls = set()
for source, anchor, replacement, suite, target in cases:
    with tempfile.TemporaryDirectory() as temp:
        lab = Path(temp)
        shutil.copytree(root / "src", lab / "src")
        (lab / "tests").mkdir()
        for file in ["unit.py", "fixture.ts", f"{suite}.test.ts"]:
            shutil.copyfile(root / "tests" / file, lab / "tests" / file)
        path = lab / "src" / f"{source}.ts"
        text = path.read_text()
        if text.count(anchor) != 1:
            sys.exit(f"expected one withdrawal point: {source}: {anchor}")
        if (suite, target) not in controls:
            print("control", suite, target, end=" ")
            check(lab, target, 0)
            controls.add((suite, target))
        path.write_text(text.replace(anchor, replacement))
        print("withdraw", source, anchor, end=" ")
        check(lab, target, 1)
print(f"PASS: {len(controls)} controls, {len(cases)} withdrawals")
