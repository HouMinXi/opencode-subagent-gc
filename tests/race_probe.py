"""Runs only in the bwrap test copy assembled by races.py."""

from concurrent.futures import ThreadPoolExecutor
from pathlib import Path


def race_probe(lab, fake_model, check):

    if Path.home() != Path("/lab/home") or Path("/home").exists():
        raise RuntimeError("sandbox only")
    directory = "/lab/work"
    port = 24111
    server = lab.start_server(port, directory)
    lab.wait_server(port, server)
    lab.wait_plugin(port)
    lab.write_permit("maintenance", directory)
    parent = lab.create(port, "parent")
    lab.prompt(port, parent, "TASK_OK")
    lab.wait_done(port, parent)
    for case in ["move", "descendant", "resume"]:
        if case != "move":
            lab.stop_server(server)
            server = lab.start_server(port, directory)
            lab.wait_server(port, server)
            lab.wait_plugin(port)
        c = lab.failed_child(port, case, parent)
        with ThreadPoolExecutor(1) as t:
            future = t.submit(lab.maintenance, port, {"confirm": "one-batch"})
            lab.wait(
                lambda future=future: Path("/lab/last").exists() or future.done(),
                6,
                "final read",
            )
            if future.done():
                raise AssertionError(str(future.result()))
            check(Path("/lab/last").read_text() == c, "stale target")
            if case == "move":
                code, _ = lab.api(
                    port, "session/" + c + "/move", {"directory": "/lab/work2"}
                )
                check(
                    code == 204
                    and lab.sql("select directory from session_v2 where id=?", (c,))
                    == [("/lab/work2",)],
                    "move",
                )
            if case == "descendant":
                nested = lab.create(port, "grand", c)
                check(lab.state(nested), "new child")
            if case == "resume":
                lab.prompt(port, c, "TASK_HOLD")
                lab.wait(lambda: "TASK_HOLD" in fake_model.events, 4, "resumed")
            Path("/lab/proceed").touch()
            response = future.result(timeout=20)
            print(
                "CONTROL",
                case,
                "absent",
                lab.state(c) is None,
                "additional_lost",
                case == "descendant" and lab.state(nested) is None,
                "result",
                response,
            )
            check(
                lab.state(c) is None
                and lab.state(parent)
                and lab.parent_notices(parent, c),
                "unexpected outcome",
            )
            if case == "descendant":
                check(lab.state(nested) is None, "cascade not observed")
            for name in ["last", "proceed"]:
                Path("/lab", name).unlink()
    other = type(lab)()
    try:
        writer = other.start_server(24127, directory)
        other.wait_server(24127, writer)
        check(
            other.api(port, "session/active")[0] == 401, "expected separate credentials"
        )
        target = lab.failed_child(port, "independent", parent)
        check(
            lab.item(lab.scan(port), target)["decision"] == "candidate",
            "expected clean candidate",
        )
        other.prompt(24127, target, "TASK_AGAIN", resume=False)
        check(
            lab.sql("select 1 from session_inbox where session_id=?", (target,)),
            "missing queue",
        )
        result = lab.maintenance(port, {"confirm": "one-batch"})
        check(
            result["reason"] == "occupied"
            and result["sent"] == 0
            and lab.state(target),
            "missing veto",
        )
        print("INDEPENDENT WRITER veto", result)
    finally:
        other.stop_all()
    print("CONTROL FINISHED")
    return 0
