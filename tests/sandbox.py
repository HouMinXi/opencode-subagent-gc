"""Offline OpenCode integration checks for preview and recycling."""

import base64
import contextlib
import http.server
import json
import os
import secrets
import socket
import sqlite3
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import ClassVar

os.umask(0o077)

RPC_ID = "opencode-subagent-gc"
RPC_METHOD = "preview"
MODEL = {"id": "labmodel", "providerID": "lab"}
DECISIONS = ["hold", "wait", "candidate"]
REASONS = ["relation", "busy", "terminal", "notice", "invalid", "success", "failure", "cancelled"]
OK_KEYS = {"status", "generation", "startedAt", "finishedAt", "total", "counts", "items", "nextOffset"}
ITEM_KEYS = {"childID", "decision", "reason", "observedAt", "dueAt"}
SUMMARY_KEYS = {
    "mode",
    "state",
    "reason",
    "examined",
    "skipped",
    "sent",
    "confirmed",
    "unknown",
    "more",
}


def fail(msg):
    raise AssertionError(msg)


def check(cond, msg):
    if not cond:
        fail(msg)


def check_isolation():
    check(socket.if_nameindex() == [(1, "lo")], f"network namespace not isolated: {socket.if_nameindex()}")
    check(not Path("/home").exists(), "/home must not be mounted")
    check(str(Path.home()) == "/lab/home", f"unexpected HOME: {Path.home()}")
    st = os.lstat("/lab")
    check(st.st_uid == os.getuid(), "/lab owner mismatch")
    check((st.st_mode & 0o777) == 0o700, f"/lab mode must be 0700, got {oct(st.st_mode & 0o777)}")
    p = Path("/lab").parent
    while True:
        s = os.lstat(p)
        check(s.st_uid in (0, os.getuid()), f"ancestor {p} owner {s.st_uid}")
        check((s.st_mode & 0o022) == 0, f"ancestor {p} group/other writable: {oct(s.st_mode & 0o777)}")
        if p == p.parent:
            break
        p = p.parent
    print("isolation OK: lo only, no /home, /lab 0700 self-owned, ancestors safe, umask 077", flush=True)


class FakeModel(http.server.BaseHTTPRequestHandler):
    events: ClassVar[list[str]] = []
    hold = threading.Event()

    def log_message(self, *a):
        pass

    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0"))
        body = json.loads(self.rfile.read(length))
        text = str(body["messages"][-1]["content"])
        kind = next(
            (
                k
                for k in [
                    "TASK_RETRY",
                    "TASK_FAIL",
                    "TASK_HOLD",
                    "TASK_OK",
                    "TASK_AGAIN",
                    "LAUNCH_OK",
                    "KEEP_JOB",
                ]
                if k in text
            ),
            "other",
        )
        if "background-result" in text:
            kind = "parent"
        self.events.append(kind)
        if kind == "TASK_RETRY" and self.events.count(kind) == 1:
            self.send_response(429)
            self.send_header("Retry-After", "1")
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(b'{"error":{"message":"retry in lab"}}')
            return
        if kind == "TASK_FAIL":
            self.send_error(400, "LAB_FAILURE")
            return
        if kind == "TASK_HOLD" and self.hold.wait(25):
            return
        reply = "ANSWER_" + kind
        data = {
            "id": "chatcmpl-lab",
            "object": "chat.completion.chunk",
            "created": int(time.time()),
            "model": "labmodel",
            "choices": [
                {"index": 0, "delta": {"role": "assistant", "content": reply}, "finish_reason": None}
            ],
        }
        if kind in ("LAUNCH_OK", "KEEP_JOB") and body["messages"][-1]["role"] == "user":
            tool, args = "subagent", {"agent": "general", "description": "Lab job", "prompt": "KEEP_JOB"}
            if kind == "KEEP_JOB":
                tool = "shell"
                args = {"command": "sleep 30", "background": True}
                check(
                    any(t["function"]["name"] == "shell" for t in body.get("tools", [])), "shell not offered"
                )
            data["choices"][0]["delta"] = {
                "role": "assistant",
                "tool_calls": [
                    {
                        "index": 0,
                        "id": "call_lab_job",
                        "type": "function",
                        "function": {
                            "name": tool,
                            "arguments": json.dumps(args),
                        },
                    }
                ],
            }
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        try:
            self.wfile.write(("data: " + json.dumps(data) + "\n\n").encode())
            data["choices"][0].update(
                delta={},
                finish_reason="tool_calls" if "tool_calls" in data["choices"][0]["delta"] else "stop",
            )
            data["usage"] = {"prompt_tokens": 2000, "completion_tokens": 10, "total_tokens": 2010}
            self.wfile.write(("data: " + json.dumps(data) + "\n\ndata: [DONE]\n\n").encode())
        except OSError:
            pass


class Lab:
    def __init__(self):
        os.environ["OPENCODE_PASSWORD"] = secrets.token_urlsafe(32)
        self.home = Path("/lab/home")
        self.db = self.home / ".local/share/opencode/opencode.db"
        self.config = self.home / ".config/opencode/opencode.json"
        self.auth = (
            "Basic " + base64.b64encode(("opencode:" + os.environ["OPENCODE_PASSWORD"]).encode()).decode()
        )
        self.servers = []

    def write_config(self, plugins, experimental=None):
        self.config.parent.mkdir(parents=True, exist_ok=True)
        cfg = {
            "model": "lab/labmodel",
            "compaction": {"auto": False},
            "plugins": plugins,
            "providers": {
                "lab": {
                    "name": "local",
                    "env": ["LAB_KEY"],
                    "package": "@opencode/ai/providers/openai-compatible",
                    "settings": {"baseURL": "http://127.0.0.1:24110/v1"},
                    "models": {"labmodel": {"name": "Lab", "limit": {"context": 260000, "output": 8192}}},
                }
            },
        }
        if experimental:
            cfg["experimental"] = experimental
        self.config.write_text(json.dumps(cfg))
        os.chmod(self.config, 0o600)

    def start_server(self, port, cwd):
        with open(f"/lab/server-{port}.log", "w") as log:
            proc = subprocess.Popen(
                ["/opt/oc", "serve", "--hostname", "127.0.0.1", "--port", str(port)],
                cwd=cwd,
                stdout=log,
                stderr=log,
            )
        self.servers.append(proc)
        return proc

    def stop_server(self, proc):
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=12)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=5)

    def stop_all(self):
        FakeModel.hold.set()
        for proc in self.servers:
            self.stop_server(proc)
        self.servers.clear()

    def api(self, port, path, body=None, method=None, timeout=15):
        req = urllib.request.Request(
            f"http://127.0.0.1:{port}/api/{path}",
            data=None if body is None else json.dumps(body).encode(),
            headers={"Content-Type": "application/json"},
            method=method,
        )
        req.add_header("Authorization", self.auth)
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                raw = r.read()
                return r.status, json.loads(raw or b"{}")
        except urllib.error.HTTPError as e:
            raw = e.read()
            try:
                parsed = json.loads(raw or b"{}")
            except (ValueError, UnicodeError):
                parsed = raw.decode("utf-8", "replace")
            return e.code, parsed

    def wait(self, fn, sec=20, desc="condition"):
        end = time.monotonic() + sec
        last = None
        while time.monotonic() < end:
            try:
                v = fn()
                if v:
                    return v
            except (urllib.error.URLError, sqlite3.OperationalError) as e:
                last = e
            time.sleep(0.1)
        raise TimeoutError(f"timeout waiting for {desc}: {last}")

    def wait_server(self, port, proc):
        def ready():
            if proc.poll() is not None:
                raise RuntimeError(f"server {port} exited early rc={proc.returncode}")
            status, body = self.api(port, "info")
            if status == 200 and body.get("version") in ("2.6.6", "2.6.7") and body.get("pid") == proc.pid:
                return body
            return None

        info = self.wait(ready, 25, f"server {port} info")
        print(f"server {port} pid={proc.pid} version={info['version']}", flush=True)

    def wait_plugin(self, port, present=True):
        def ready():
            status, body = self.api(port, "plugin")
            if status != 200:
                return None
            data = body.get("data", [])
            hit = [p for p in data if p.get("id") == RPC_ID]
            if present:
                return hit[0] if hit and hit[0].get("state", {}).get("status") == "active" else None
            return True if not hit else None

        v = self.wait(ready, 20, f"plugin present={present} on {port}")
        if present:
            print(f"plugin active on {port}: {v.get('source')}", flush=True)
        else:
            print(f"plugin absent on {port}", flush=True)

    def rpc_raw(self, port, payload):
        return self.api(port, f"rpc/{RPC_ID}/{RPC_METHOD}", payload)

    def rpc_method_raw(self, port, method, payload):
        return self.api(port, f"rpc/{RPC_ID}/{method}", payload)

    def rpc_method(self, port, method, input_value):
        status, body = self.rpc_method_raw(port, method, {"input": input_value})
        check(status == 200, f"RPC {method} HTTP {status}: {body}")
        check(isinstance(body, dict) and "output" in body, f"missing output for {method}: {body}")
        return body["output"]

    def rpc(self, port, input_value):
        status, body = self.rpc_raw(port, {"input": input_value})
        check(status == 200, f"RPC HTTP {status}: {body}")
        check(isinstance(body, dict) and "output" in body, f"missing output: {body}")
        return body["output"]

    def permit_path(self):
        return self.home / ".config/opencode-subagent-gc.json"

    def pending_path(self):
        return self.home / ".config/opencode-subagent-gc.pending"

    def write_permit(self, mode, directory):
        path = self.permit_path()
        path.parent.mkdir(parents=True, exist_ok=True)
        os.chmod(self.home / ".config", 0o700)
        path.write_text(
            json.dumps(
                {"mode": mode, "directory": directory, "acceptRisk": "interrupt-and-recursive-delete"}
            )
        )
        os.chmod(path, 0o600)
        check(path.is_file() and not path.is_symlink(), "permit is not a regular file")

    def clear_state_files(self):
        for path in (self.permit_path(), self.pending_path()):
            with contextlib.suppress(FileNotFoundError):
                path.unlink()

    def status(self, port):
        return self.rpc_method(port, "status", {})

    def maintenance(self, port, input_value):
        return self.rpc_method(port, "maintenance", input_value)

    def failed_child(self, port, name, parent):
        child = self.create(port, name, parent)
        self.prompt(port, child, "TASK_FAIL")
        self.wait(
            lambda: self.reports(child) and self.done(port, child) and self.done(port, parent),
            25,
            f"failed child {name}",
        )
        return child

    def success_child(self, port, name, parent):
        child = self.create(port, name, parent)
        self.prompt(port, child, "TASK_OK")
        self.wait(
            lambda: (
                self.reports(child)
                and self.parent_notices(parent, child)
                and self.done(port, child)
                and self.done(port, parent)
            ),
            25,
            f"success child {name}",
        )
        return child

    def validate_ok(self, out, offset=0):
        check(out.get("status") == "ok", f"expected ok, got {out}")
        check(set(out) == OK_KEYS, f"ok keys mismatch: {set(out) ^ OK_KEYS}")
        check(isinstance(out["generation"], str) and out["generation"], "bad generation")
        for k in ("startedAt", "finishedAt", "total"):
            check(
                isinstance(out[k], int) and not isinstance(out[k], bool) and out[k] >= 0, f"bad {k}: {out[k]}"
            )
        check(out["finishedAt"] >= out["startedAt"], "finishedAt before startedAt")
        counts = out["counts"]
        check(set(counts) == {"byDecision", "byReason"}, f"counts keys: {counts}")
        check(set(counts["byDecision"]) == set(DECISIONS), f"byDecision keys: {counts['byDecision']}")
        check(set(counts["byReason"]) == set(REASONS), f"byReason keys: {counts['byReason']}")
        for group in counts.values():
            check(all(isinstance(v, int) and v >= 0 for v in group.values()), f"bad count values: {group}")
            check(sum(group.values()) == out["total"], f"count sum != total: {group} vs {out['total']}")
        items = out["items"]
        check(isinstance(items, list) and len(items) <= 100, "bad items length")
        check(len(items) == min(100, max(0, out["total"] - offset)), "items length vs total/offset")
        ids = [it["childID"] for it in items]
        check(ids == sorted(ids), "items not sorted by childID")
        for it in items:
            check(set(it) == ITEM_KEYS, f"item keys mismatch: {it}")
            check(isinstance(it["childID"], str) and it["childID"], "bad childID")
            check(it["decision"] in DECISIONS, f"bad decision: {it}")
            check(it["reason"] in REASONS, f"bad reason: {it}")
            check(
                isinstance(it["observedAt"], int)
                and out["startedAt"] <= it["observedAt"] <= out["finishedAt"],
                f"bad observedAt: {it}",
            )
            if it["reason"] == "success":
                check(isinstance(it["dueAt"], int) and it["dueAt"] >= 0, f"success needs dueAt: {it}")
            else:
                check(it["dueAt"] is None, f"non-success dueAt must be null: {it}")
        nxt = out["nextOffset"]
        if offset + len(items) < out["total"]:
            check(nxt == offset + len(items), f"bad nextOffset: {nxt}")
        else:
            check(nxt is None, f"last page nextOffset must be null: {nxt}")
        return out

    def scan(self, port=24111):
        out = self.rpc(port, {})
        check(
            isinstance(out, dict) and out.get("status") == "scanning",
            f"initial scan must return scanning: {out}",
        )
        check(set(out) == {"status", "generation"}, f"scanning keys: {out}")
        gen = out["generation"]
        check(isinstance(gen, str) and gen, f"bad generation: {gen}")
        end = time.monotonic() + 15
        last = None
        while time.monotonic() < end:
            out = self.rpc(port, {"generation": gen, "offset": 0})
            last = out
            if out.get("status") == "ok":
                return self.validate_ok(out, 0)
            if out.get("status") == "unavailable":
                fail(f"scan unavailable: {out}")
            check(out.get("status") == "scanning", f"unexpected scan status: {out}")
            time.sleep(0.1)
        fail(f"scan did not finish: {last}")

    def sql(self, query, args=()):
        check(self.db.is_file(), f"database missing: {self.db}")
        with contextlib.closing(sqlite3.connect(self.db.as_uri() + "?mode=ro", uri=True, timeout=2)) as db:
            return db.execute(query, args).fetchall()

    def create(self, port, name, parent=None):
        body = {"title": name, "model": MODEL}
        if parent:
            body.update(parentID=parent, agent="general")
        status, resp = self.api(port, "session", body)
        check(status == 200, f"create session failed {status}: {resp}")
        row = resp["data"]
        check(row.get("parentID") == parent, f"parent mismatch: {row}")
        return row["id"]

    def prompt(self, port, session, text, **extra):
        body = {"text": text, **extra}
        status, resp = self.api(port, f"session/{session}/prompt", body)
        check(status == 200, f"prompt failed {status}: {resp}")
        return resp

    def state(self, session):
        rows = self.sql(
            "select idle_outcome,time_busy,time_idle,time_suspended,time_updated from session_v2 where id=?",
            (session,),
        )
        return rows[0] if rows else None

    def reports(self, session):
        return self.sql(
            "select json_extract(data,'$.metadata.state'),substr(json_extract(data,'$.text'),1,300),time_created "
            "from session_message where type='synthetic' and json_extract(data,'$.metadata.childID')=? order by seq",
            (session,),
        )

    def parent_notices(self, parent, child):
        return self.sql(
            "select seq,json_extract(data,'$.metadata.state') from session_message "
            "where session_id=? and type='synthetic' and json_extract(data,'$.metadata.childID')=? order by seq",
            (parent, child),
        )

    def done(self, port, session):
        st = self.state(session)
        if not st or not st[0]:
            return False
        active = self.api(port, "session/active")[1].get("data", [])
        jobs = self.sql("select id from job where child_session_id=? or session_id=?", (session, session))
        return session not in active and not jobs

    def wait_done(self, port, *sessions, sec=25):
        self.wait(lambda: all(self.done(port, s) for s in sessions), sec, f"done {sessions}")

    def item(self, out, child):
        hits = [it for it in out["items"] if it["childID"] == child]
        return hits[0] if hits else None

    def snapshot(self, sessions):
        rows = {}
        for s in sessions:
            rows[("session", s)] = self.sql(
                "select id,parent_id,directory,project_id,idle_outcome,time_busy,time_idle,time_updated,time_suspended,doorbell "
                "from session_v2 where id=? order by id",
                (s,),
            )
            rows[("messages", s)] = self.sql(
                "select seq,id,type,time_created,data from session_message where session_id=? order by seq",
                (s,),
            )
        return rows


def validate_summary(
    out,
    *,
    mode=None,
    state=None,
    reason=None,
    examined=None,
    skipped=None,
    sent=None,
    confirmed=None,
    unknown=None,
    more=None,
):
    check(isinstance(out, dict), f"summary not an object: {out}")
    if out.get("state") == "busy":
        check(state == "busy", "unexpected concurrent execution")
        check(set(out) == {"state"}, f"busy summary keys: {out}")
        return out
    check(set(out) == SUMMARY_KEYS, f"summary keys mismatch: {set(out) ^ SUMMARY_KEYS}")
    check(out["mode"] in ("auto", "maintenance", "preview"), f"bad mode: {out}")
    check(out["state"] in ("disabled", "idle", "running", "stopped", "blocked"), f"bad state: {out}")
    check(
        out["reason"] in ("permission", "none", "cancelled", "occupied", "deadline", "check", "pending"),
        f"bad reason: {out}",
    )
    for key in ("examined", "skipped", "sent", "confirmed", "unknown"):
        value = out[key]
        check(isinstance(value, int) and not isinstance(value, bool) and value >= 0, f"bad {key}: {out}")
    check(out["examined"] == out["skipped"] + out["sent"], f"examined != skipped + sent: {out}")
    check(out["unknown"] == out["sent"] - out["confirmed"], f"unknown != sent - confirmed: {out}")
    check(isinstance(out["more"], bool), f"bad more: {out}")
    for key, expected in (
        ("mode", mode),
        ("state", state),
        ("reason", reason),
        ("examined", examined),
        ("skipped", skipped),
        ("sent", sent),
        ("confirmed", confirmed),
        ("unknown", unknown),
        ("more", more),
    ):
        if expected is not None:
            check(out[key] == expected, f"{key} expected {expected}: {out}")
    return out


def repeated_failure(lab, port, discard):
    parent = lab.create(port, "Delayed reports")
    lab.prompt(port, parent, "TASK_OK")
    lab.wait_done(port, parent)
    anchor = lab.sql("select id from session_message where session_id=? and type='user'", (parent,))[0][0]
    path = f"session/{parent}"
    status, _ = lab.api(port, path + "/revert/stage", {"messageID": anchor, "files": False})
    check(status == 200, "could not pause delivery")
    child = lab.create(port, "Repeated failure", parent)

    def pending():
        return lab.sql(
            "select id,time_created from session_inbox where session_id=? and type='synthetic' "
            "and json_extract(payload,'$.metadata.childID')=? and json_extract(payload,'$.metadata.state')='error' "
            "order by enqueued_seq",
            (parent, child),
        )

    for count in (1, 2):
        lab.prompt(port, child, "TASK_FAIL")
        lab.wait(lambda count=count: len(pending()) == count and lab.done(port, child), 10, "failure queued")
    notices = pending()
    check(not lab.reports(child) and notices[0][1] < lab.state(child)[2], "expected old report still queued")
    expected = [row[0] for row in notices]
    if discard:
        cancelled = expected.pop(discard - 1)
        status, _ = lab.api(port, f"{path}/inbox/{cancelled}", method="DELETE")
        check(status == 204 and [r[0] for r in pending()] == expected, "wrong report cancelled")
    check(lab.item(lab.scan(port), child)["reason"] == "busy", "pending report ignored")
    status, _ = lab.api(port, path + "/revert", method="DELETE")
    check(status in (200, 204), "revert did not clear")
    lab.wait(
        lambda: len(lab.reports(child)) == len(expected) and lab.done(port, parent), 12, "delayed delivery"
    )
    actual = lab.sql(
        "select id from session_message where session_id=? and type='synthetic' order by seq", (parent,)
    )
    check([r[0] for r in actual] == expected and not pending(), "wrong report delivered")
    check(lab.reports(child)[-1][2] > lab.state(child)[2], "not a late delivery")
    item = lab.item(lab.scan(port), child)
    pair = ("hold", "notice") if discard else ("candidate", "failure")
    print(
        "repeated failure: discarded",
        discard,
        "latest delivered",
        discard != 2,
        "preview",
        item["decision"],
        item["reason"],
    )
    check((item["decision"], item["reason"]) == pair, "ambiguous delivery misclassified")


def recycle_checks(lab):
    print("\n== recycle RPC, maintenance and safe defaults ==", flush=True)
    directory = "/lab/work-recycle"
    Path(directory).mkdir(parents=True, exist_ok=True)
    os.chmod(directory, 0o700)
    lab.clear_state_files()
    server = lab.start_server(24141, directory)
    try:
        lab.wait_server(24141, server)
        lab.wait_plugin(24141, True)

        status = validate_summary(
            lab.status(24141),
            mode="preview",
            state="idle",
            reason="none",
            examined=0,
            skipped=0,
            sent=0,
            confirmed=0,
            unknown=0,
            more=False,
        )
        print(f"no-permit status OK: {status}", flush=True)
        stats = lab.rpc_method(24141, "stats", {})
        check(stats["batches"] == 0 and stats["last"] is None, "stats must start empty")

        parent = lab.create(24141, "RecycleParent")
        lab.prompt(24141, parent, "TASK_OK")
        lab.wait_done(24141, parent)
        failed = lab.failed_child(24141, "RecycleFailed", parent)
        sibling = lab.success_child(24141, "RecycleSibling", parent)
        preview = lab.scan(24141)
        item = lab.item(preview, failed)
        check(
            item and item["decision"] == "candidate" and item["reason"] == "failure",
            f"failed child not candidate: {item}",
        )
        sib_item = lab.item(preview, sibling)
        check(
            sib_item and sib_item["decision"] == "wait" and sib_item["reason"] == "success",
            f"sibling not wait/success: {sib_item}",
        )

        for bad in (
            {"confirm": "one-batch", "childID": failed},
            {"confirm": "one-batch", "extra": 1},
            {"confirm": "two-batches"},
            {},
        ):
            status_code, body = lab.rpc_method_raw(24141, "maintenance", {"input": bad})
            check(
                status_code == 400 and "rpc.invalid_input" in json.dumps(body),
                f"invalid maintenance accepted: {bad} -> {status_code} {body}",
            )
        status_code, body = lab.rpc_method_raw(24141, "status", {"input": {"childID": failed}})
        check(
            status_code == 400 and "rpc.invalid_input" in json.dumps(body),
            f"invalid status accepted: {status_code} {body}",
        )
        check(lab.state(failed) is not None, "invalid input deleted target")
        print("invalid maintenance/status input rejected OK", flush=True)

        veto = validate_summary(
            lab.maintenance(24141, {"confirm": "one-batch"}),
            mode="preview",
            state="disabled",
            reason="permission",
            examined=0,
            skipped=0,
            sent=0,
            confirmed=0,
            unknown=0,
            more=False,
        )
        check(lab.state(failed) is not None, "no-permit maintenance deleted target")
        validate_summary(
            lab.status(24141),
            mode="preview",
            state="idle",
            reason="none",
            examined=0,
            skipped=0,
            sent=0,
            confirmed=0,
            unknown=0,
            more=False,
        )
        print(f"no-permit veto OK: {veto}", flush=True)

        lab.write_permit("maintenance", directory)
        validate_summary(
            lab.status(24141),
            mode="maintenance",
            state="idle",
            reason="none",
            examined=0,
            skipped=0,
            sent=0,
            confirmed=0,
            unknown=0,
            more=False,
        )
        summary = validate_summary(
            lab.maintenance(24141, {"confirm": "one-batch"}),
            mode="maintenance",
            state="idle",
            reason="none",
            examined=2,
            skipped=1,
            sent=1,
            confirmed=1,
            unknown=0,
            more=False,
        )
        check(lab.state(failed) is None, "failed candidate was not removed")
        check(
            lab.state(parent) is not None and lab.state(sibling) is not None,
            "parent or sibling was removed",
        )
        check(lab.parent_notices(parent, failed), "parent receipt for removed child was lost")
        check(not lab.pending_path().exists(), "confirmed removal left pending witness")
        validate_summary(
            lab.status(24141),
            mode="maintenance",
            state="idle",
            reason="none",
            examined=2,
            skipped=1,
            sent=1,
            confirmed=1,
            unknown=0,
            more=False,
        )
        after = lab.scan(24141)
        check(lab.item(after, failed) is None, "removed child still in preview")
        check(
            lab.item(after, sibling) and lab.item(after, sibling)["decision"] == "wait",
            "sibling disappeared from preview",
        )
        print(f"maintenance positive removal OK: {summary}", flush=True)
        stats = lab.rpc_method(24141, "stats", {})
        check(stats["confirmed"] == 1 and stats["last"]["summary"] == summary, "stats mismatch")
        print(f"verified sweep statistics: {stats}", flush=True)
        lab.write_config([])
        lab.wait_plugin(24141, False)
        lab.write_config(["/opt"])
        lab.wait_plugin(24141, True)
        lab.wait_server(24141, server)
        resumed = lab.rpc_method(24141, "stats", {})
        check(resumed["batches"] == 0 and resumed["last"] is None, "instance was not replaced")
        check(resumed["process"] == stats["process"], "completed totals lost after reload")
        print("same-process reload kept completed totals OK", flush=True)

        parent_occ = lab.create(24141, "RecycleOccParent")
        lab.prompt(24141, parent_occ, "TASK_OK")
        lab.wait_done(24141, parent_occ)
        anchor = lab.sql("select id from session_message where session_id=? and type='user'", (parent_occ,))[
            0
        ][0]
        status_code, _ = lab.api(
            24141, f"session/{parent_occ}/revert/stage", {"messageID": anchor, "files": False}
        )
        check(status_code == 200, "could not pause delivery for occupied check")
        child_occ = lab.create(24141, "RecycleOccChild", parent_occ)
        lab.prompt(24141, child_occ, "TASK_FAIL")
        lab.wait(
            lambda: lab.sql(
                "select id from session_inbox where session_id=? and type='synthetic' "
                "and json_extract(payload,'$.metadata.childID')=?",
                (parent_occ, child_occ),
            )
            and lab.done(24141, child_occ),
            15,
            "pending inbox for occupied check",
        )
        parent2 = lab.create(24141, "RecycleParent2")
        lab.prompt(24141, parent2, "TASK_OK")
        lab.wait_done(24141, parent2)
        failed2 = lab.failed_child(24141, "RecycleFailed2", parent2)
        preview2 = lab.scan(24141)
        item2 = lab.item(preview2, failed2)
        check(
            item2 and item2["decision"] == "candidate" and item2["reason"] == "failure",
            f"second failed child not candidate: {item2}",
        )
        active = lab.api(24141, "session/active")[1].get("data", [])
        check(
            parent_occ not in active and child_occ not in active,
            f"occupied family still active: {active}",
        )
        occupied = validate_summary(
            lab.maintenance(24141, {"confirm": "one-batch"}),
            mode="maintenance",
            state="stopped",
            reason="occupied",
            examined=0,
            skipped=0,
            sent=0,
            confirmed=0,
            unknown=0,
            more=True,
        )
        check(lab.state(failed2) is not None, "occupied maintenance deleted candidate")
        validate_summary(
            lab.status(24141),
            mode="maintenance",
            state="stopped",
            reason="occupied",
            examined=0,
            skipped=0,
            sent=0,
            confirmed=0,
            unknown=0,
            more=True,
        )
        print(f"global occupied precondition OK: {occupied}", flush=True)

        status_code, _ = lab.api(24141, f"session/{parent_occ}/revert", method="DELETE")
        check(status_code in (200, 204), "revert did not clear occupied check")
        lab.wait(
            lambda: lab.reports(child_occ) and lab.done(24141, parent_occ),
            15,
            "occupied check delivery",
        )

        lab.write_permit("auto", directory)
        auto_veto = validate_summary(
            lab.maintenance(24141, {"confirm": "one-batch"}),
            mode="auto",
            state="disabled",
            reason="permission",
            examined=0,
            skipped=0,
            sent=0,
            confirmed=0,
            unknown=0,
            more=False,
        )
        check(lab.state(failed2) is not None, "auto permit accepted maintenance request")
        check(lab.status(24141)["mode"] == "auto", "status did not report auto mode")
        time.sleep(1.5)
        check(lab.state(failed2) is not None, "auto deleted before five-minute wait")
        print(f"auto rejects maintenance OK: {auto_veto}", flush=True)

        lab.write_permit("maintenance", directory)
        summary2 = validate_summary(
            lab.maintenance(24141, {"confirm": "one-batch"}),
            mode="maintenance",
            state="idle",
            reason="none",
            examined=3,
            skipped=1,
            sent=2,
            confirmed=2,
            unknown=0,
            more=False,
        )
        check(lab.state(child_occ) is None and lab.state(failed2) is None, "maintenance missed candidates")
        check(
            lab.state(parent_occ) is not None
            and lab.state(parent2) is not None
            and lab.state(sibling) is not None,
            "maintenance removed parent or sibling",
        )
        check(lab.parent_notices(parent_occ, child_occ), "occupied parent receipt was lost")
        print(f"maintenance after auto switch OK: {summary2}", flush=True)
        cumulative = lab.rpc_method(24141, "stats", {})["process"]
        check(cumulative["epoch"] == stats["process"]["epoch"], "epoch changed during execution")
        check(cumulative["confirmed"] == cumulative["sent"] == 3, "incorrect cumulative totals")
        lab.stop_server(server)
        server = lab.start_server(24141, directory)
        lab.wait_server(24141, server)
        lab.wait_plugin(24141, True)
        check(lab.rpc_method(24141, "stats", {})["process"] is None, "totals survived restart")
        check(lab.maintenance(24141, {"confirm": "one-batch"})["sent"] == 0, "unexpected deletion")
        fresh = lab.rpc_method(24141, "stats", {})["process"]
        check(fresh["batches"] == 1 and fresh["epoch"] != cumulative["epoch"], "stale epoch")
        print("process totals reset on restart OK", flush=True)
    finally:
        lab.stop_server(server)
        lab.clear_state_files()


def auto_checks(lab):
    print("\n== adaptive auto integration ==", flush=True)
    directory = "/lab/work-auto"
    Path(directory).mkdir(parents=True, exist_ok=True)
    os.chmod(directory, 0o700)
    lab.clear_state_files()
    lab.write_permit("auto", directory)
    permit = lab.permit_path()
    permit.write_text(json.dumps({**json.loads(permit.read_text()), "pace": "adaptive"}))
    started = time.monotonic()
    server = lab.start_server(24151, directory)
    try:
        lab.wait_server(24151, server)
        lab.wait_plugin(24151, True)
        parent = lab.create(24151, "AutoParent")
        lab.prompt(24151, parent, "TASK_OK")
        lab.wait_done(24151, parent)
        targets = [lab.failed_child(24151, f"AutoFailed{i}", parent) for i in range(6)]
        failed = targets[0]
        sibling = lab.success_child(24151, "AutoSibling", parent)
        preview = lab.scan(24151)
        item = lab.item(preview, failed)
        check(
            item and item["decision"] == "candidate" and item["reason"] == "failure",
            f"auto candidate missing: {item}",
        )
        veto = validate_summary(
            lab.maintenance(24151, {"confirm": "one-batch"}),
            mode="auto",
            state="disabled",
            reason="permission",
            examined=0,
            skipped=0,
            sent=0,
            confirmed=0,
            unknown=0,
            more=False,
        )
        check(lab.state(failed) is not None, "auto mode accepted maintenance request")

        def stats_after(n):
            out = lab.rpc_method(24151, "stats", {})
            return out if out["batches"] >= n else None

        first = lab.wait(lambda: stats_after(1), 360, "auto five-minute removal")
        elapsed = time.monotonic() - started
        check(elapsed >= 300, f"auto removed too early: {elapsed:.1f}s")
        check(
            lab.state(parent) is not None and lab.state(sibling) is not None,
            "auto removed parent or sibling",
        )
        check(first["confirmed"] == 5 and first["last"]["backlog"], f"bad first batch: {first}")
        check(sum(lab.state(c) is not None for c in targets) == 1, "first batch did not stop at five")
        print(f"first batch after {elapsed:.1f}s: {first}, veto={veto}", flush=True)
        second = lab.wait(lambda: stats_after(2), 145, "adaptive follow-up batch")
        total = time.monotonic() - started
        check(total >= 420 and total - elapsed >= 119.5, "fast batch fired too early")
        check(second["confirmed"] == 6 and second["sent"] == 6, f"bad second batch: {second}")
        check(
            all(lab.state(c) is None and lab.parent_notices(parent, c) for c in targets),
            "missing receipt or remaining target",
        )
        check(
            lab.state(parent) and lab.state(sibling) and not lab.pending_path().exists(),
            "lost controls or pending",
        )
        print(f"adaptive batch after {total:.1f}s: {second}", flush=True)
    finally:
        lab.stop_server(server)
        lab.clear_state_files()


def main():
    check_isolation()
    lab = Lab()
    for d in ("/lab/home", "/lab/work", "/lab/work2", "/lab/work3"):
        Path(d).mkdir(parents=True, exist_ok=True)
        os.chmod(d, 0o700)
    Path("/lab/home/.config/opencode").mkdir(parents=True, exist_ok=True)
    os.chmod("/lab/home/.config/opencode", 0o700)
    lab.write_config(["/opt"])

    fake = http.server.ThreadingHTTPServer(("127.0.0.1", 24110), FakeModel)
    threading.Thread(target=fake.serve_forever, daemon=True).start()
    try:
        recycle_checks(lab)
        if Path("/lab/auto-test").exists() or "--auto" in sys.argv:
            auto_checks(lab)
        server = lab.start_server(24111, "/lab/work")
        lab.wait_server(24111, server)
        lab.wait_plugin(24111, True)

        print("\n== empty scan ==", flush=True)
        empty = lab.scan(24111)
        check(
            empty["total"] == 0 and empty["items"] == [] and empty["nextOffset"] is None,
            f"empty scan not empty: {empty}",
        )
        gen1 = empty["generation"]
        empty2 = lab.scan(24111)
        check(empty2["generation"] != gen1, "generation reused across scans")
        gen_cur = empty2["generation"]
        print(f"empty OK generation={gen1} next={gen_cur}", flush=True)

        print("\n== strict invalid input ==", flush=True)
        bad_inputs = [
            {"generation": "x"},
            {"generation": "", "offset": 0},
            {"generation": 1, "offset": 0},
            {"generation": "x", "offset": -1},
            {"generation": "x", "offset": 1.5},
            {"generation": "x", "offset": "0"},
            {"generation": "x", "offset": 0, "extra": 1},
            {"directory": "/lab/work"},
            {"generation": "x", "offset": 0, "delete": True},
            [],
            None,
        ]
        for bad in bad_inputs:
            status, body = lab.rpc_raw(24111, {"input": bad})
            check(status == 400, f"invalid input accepted: {bad} -> {status} {body}")
            blob = json.dumps(body)
            check("rpc.invalid_input" in blob, f"wrong error for {bad}: {body}")
        status, body = lab.rpc_raw(24111, {})
        check(
            status == 400 and "rpc.invalid_input" in json.dumps(body),
            f"missing input not rejected: {status} {body}",
        )
        print(f"invalid params OK ({len(bad_inputs) + 1} cases rejected with rpc.invalid_input)", flush=True)

        print("\n== business unavailable reasons ==", flush=True)
        out = lab.rpc(24111, {"generation": gen_cur, "offset": 1})
        check(out == {"status": "unavailable", "reason": "offset"}, f"offset misalignment: {out}")
        out = lab.rpc(24111, {"generation": gen_cur, "offset": 100})
        check(out == {"status": "unavailable", "reason": "offset"}, f"offset out of range: {out}")
        out = lab.rpc(24111, {"generation": "missing-generation", "offset": 0})
        check(out == {"status": "unavailable", "reason": "stale"}, f"stale generation: {out}")
        print("unavailable reasons OK: offset, stale", flush=True)

        print("\n== success wait, follow-up reset, no side effects ==", flush=True)
        parent = lab.create(24111, "LabParent")
        child = lab.create(24111, "LabChild", parent)
        lab.prompt(24111, child, "TASK_OK")
        lab.wait(
            lambda: (
                lab.reports(child)
                and lab.parent_notices(parent, child)
                and lab.done(24111, child)
                and lab.done(24111, parent)
            ),
            25,
            "success child",
        )
        st = lab.state(child)
        rep = lab.reports(child)
        check(st[0] == "succeeded" and rep and rep[-1][0] == "completed", f"success state: {st} {rep}")
        before = lab.snapshot([parent, child])
        out = lab.scan(24111)
        it = lab.item(out, child)
        check(it and it["decision"] == "wait" and it["reason"] == "success", f"success item: {it}")
        updated = lab.sql("select time_updated from session_v2 where id=?", (child,))[0][0]
        expected_due = max(rep[-1][2], updated) + 3600000
        check(it["dueAt"] == expected_due, f"dueAt {it['dueAt']} != {expected_due}")
        check(out["total"] == 1, f"root parent leaked into total: {out['total']}")
        after_scan = lab.snapshot([parent, child])
        check(before == after_scan, "scan changed session/message rows")
        print(
            f"success wait OK child={child} dueAt={it['dueAt']} (boundary +1h not waited); DB rows unchanged",
            flush=True,
        )

        lab.prompt(24111, child, "TASK_AGAIN")
        lab.wait(
            lambda: (
                len(lab.reports(child)) == 2
                and len(lab.parent_notices(parent, child)) == 2
                and lab.done(24111, child)
                and lab.done(24111, parent)
            ),
            25,
            "follow-up",
        )
        rep2 = lab.reports(child)
        before2 = lab.snapshot([parent, child])
        out2 = lab.scan(24111)
        it2 = lab.item(out2, child)
        updated2 = lab.sql("select time_updated from session_v2 where id=?", (child,))[0][0]
        expected_due2 = max(rep2[-1][2], updated2) + 3600000
        check(it2 and it2["decision"] == "wait" and it2["reason"] == "success", f"follow-up item: {it2}")
        check(
            it2["dueAt"] == expected_due2 and it2["dueAt"] > it["dueAt"],
            f"follow-up dueAt not reset: {it} -> {it2}",
        )
        after = lab.snapshot([parent, child])
        check(before2 == after, "second scan changed session/message rows")
        check(lab.state(child) is not None and lab.state(parent) is not None, "sessions disappeared")
        print(f"follow-up reset OK old={it['dueAt']} new={it2['dueAt']}; DB rows unchanged", flush=True)

        print("\n== failure and queued follow-up recovery ==", flush=True)
        child_f = lab.create(24111, "LabFail", parent)
        lab.prompt(24111, child_f, "TASK_FAIL")
        lab.wait(
            lambda: lab.reports(child_f) and lab.done(24111, child_f) and lab.done(24111, parent),
            25,
            "failure child",
        )
        out = lab.scan(24111)
        itf = lab.item(out, child_f)
        check(
            itf and itf["decision"] == "candidate" and itf["reason"] == "failure" and itf["dueAt"] is None,
            f"failure item: {itf}",
        )
        print(f"failure candidate OK: {itf}", flush=True)

        lab.prompt(24111, child_f, "TASK_AGAIN", resume=False)
        out = lab.scan(24111)
        itq = lab.item(out, child_f)
        check(
            itq and itq["decision"] == "hold" and itq["reason"] in ("busy", "terminal"),
            f"queued follow-up not held: {itq}",
        )
        print(f"queued follow-up held OK: {itq}", flush=True)
        lab.prompt(24111, child_f, "TASK_AGAIN")
        lab.wait(
            lambda: len(lab.reports(child_f)) >= 2 and lab.done(24111, child_f) and lab.done(24111, parent),
            25,
            "recovered child",
        )
        out = lab.scan(24111)
        itr = lab.item(out, child_f)
        check(
            itr and itr["decision"] == "wait" and itr["reason"] == "success", f"recovered child item: {itr}"
        )
        print(f"follow-up recovery OK: old failure replaced by {itr}", flush=True)

        print("\n== running cancel ==", flush=True)
        child_c = lab.create(24111, "LabCancel", parent)
        lab.prompt(24111, child_c, "TASK_HOLD")
        lab.wait(lambda: "TASK_HOLD" in FakeModel.events, 15, "TASK_HOLD event")
        out = lab.scan(24111)
        itc = lab.item(out, child_c)
        check(
            itc and itc["decision"] == "hold" and itc["reason"] in ("busy", "terminal"),
            f"running child not held: {itc}",
        )
        status, resp = lab.api(24111, f"session/{child_c}/interrupt", method="POST")
        check(status == 200, f"interrupt failed: {status} {resp}")
        lab.wait(
            lambda: lab.reports(child_c) and lab.done(24111, child_c) and lab.done(24111, parent),
            25,
            "cancelled child",
        )
        stc = lab.state(child_c)
        repc = lab.reports(child_c)
        check(stc[0] == "interrupted" and repc[-1][0] == "cancelled", f"cancel state: {stc} {repc}")
        out = lab.scan(24111)
        itc2 = lab.item(out, child_c)
        check(
            itc2
            and itc2["decision"] == "candidate"
            and itc2["reason"] == "cancelled"
            and itc2["dueAt"] is None,
            f"cancel item: {itc2}",
        )
        print(f"running cancel OK: during={itc} final={itc2}", flush=True)

        print("\n== 429 retry ==", flush=True)
        child_r = lab.create(24111, "LabRetry", parent)
        lab.prompt(24111, child_r, "TASK_RETRY")
        lab.wait(
            lambda: (
                FakeModel.events.count("TASK_RETRY") >= 1
                and lab.state(child_r)
                and lab.state(child_r)[3] is not None
            ),
            10,
            "retry active",
        )
        out = lab.scan(24111)
        itr1 = lab.item(out, child_r)
        check(
            itr1 and itr1["decision"] == "hold" and itr1["reason"] in ("busy", "terminal"),
            f"retry not held: {itr1}",
        )
        lab.wait(
            lambda: (
                FakeModel.events.count("TASK_RETRY") >= 2
                and lab.reports(child_r)
                and lab.done(24111, child_r)
                and lab.done(24111, parent)
            ),
            25,
            "retry done",
        )
        rep_r = lab.reports(child_r)
        check(rep_r[-1][0] == "completed", f"retry final report: {rep_r}")
        out = lab.scan(24111)
        itr2 = lab.item(out, child_r)
        check(
            itr2 and itr2["decision"] == "wait" and itr2["reason"] == "success", f"retry final item: {itr2}"
        )
        print(
            f"429 retry OK: during={itr1} final={itr2} attempts={FakeModel.events.count('TASK_RETRY')}",
            flush=True,
        )

        print("\n== second directory isolation ==", flush=True)
        server2 = lab.start_server(24121, "/lab/work2")
        lab.wait_server(24121, server2)
        lab.wait_plugin(24121, True)
        parent2 = lab.create(24121, "LabParent2")
        child2 = lab.create(24121, "LabChild2", parent2)
        lab.prompt(24121, child2, "TASK_OK")
        lab.wait(
            lambda: lab.reports(child2) and lab.done(24121, child2) and lab.done(24121, parent2),
            25,
            "work2 child",
        )
        out_w2 = lab.scan(24121)
        check(
            out_w2["total"] == 1
            and lab.item(out_w2, child2)
            and lab.item(out_w2, child2)["decision"] == "wait",
            f"work2 scan: {out_w2}",
        )
        out_w1 = lab.scan(24111)
        check(lab.item(out_w1, child2) is None, "work2 child leaked into work1")
        check(lab.item(out_w2, child) is None, "work1 child leaked into work2")
        cross = lab.rpc(24121, {"generation": out_w1["generation"], "offset": 0})
        check(cross == {"status": "unavailable", "reason": "stale"}, f"cross-directory generation: {cross}")

        def location_ready():
            status, listing = lab.api(24111, "plugin?location%5Bdirectory%5D=%2Flab%2Fwork2")
            check(status == 200, f"location not found {listing}")
            return any(
                entry.get("id") == RPC_ID and entry["state"]["status"] == "active"
                for entry in listing["data"]
            )

        lab.wait(location_ready, 10, "second location plugin startup")

        def routed(value):
            status, payload = lab.api(
                24111, f"rpc/{RPC_ID}/{RPC_METHOD}?location%5Bdirectory%5D=%2Flab%2Fwork2", {"input": value}
            )
            check(status == 200, f"location RPC failed: {status} {payload}")
            return payload["output"]

        routed_start = routed({})
        check(routed_start["status"] == "scanning", "routed scan unavailable")

        def routed_result():
            result = routed({"generation": routed_start["generation"], "offset": 0})
            return result if result["status"] != "scanning" else None

        other = lab.validate_ok(lab.wait(routed_result, 12, "routed scan"))
        check(other["total"] == 1 and lab.item(other, child2), "same-host second directory mismatch")
        check(
            lab.rpc(24111, {"generation": out_w1["generation"], "offset": 0}) == out_w1,
            "first directory changed",
        )
        check(routed({"generation": out_w1["generation"], "offset": 0}) == cross, "same-host generation leak")
        print("same host, two directories OK", flush=True)
        print(
            f"two directories OK: work1 total={out_w1['total']} work2 total={out_w2['total']} cross=stale",
            flush=True,
        )

        print("\n== idle-then-cancel attempt (subagent_join) ==", flush=True)
        lab.stop_server(server2)
        lab.stop_server(server)
        lab.write_config(["/opt"], experimental={"subagent_join": True})
        server3 = lab.start_server(24131, "/lab/work3")
        try:
            lab.wait_server(24131, server3)
            lab.wait_plugin(24131, True)
            for discard in (2, 1, 0):
                repeated_failure(lab, 24131, discard)
            parent3 = lab.create(24131, "LabJoinParent")
            lab.prompt(24131, parent3, "LAUNCH_OK")
            job = lab.wait(
                lambda: lab.sql(
                    "select id,notification_id from job where kind='subagent' and session_id=?", (parent3,)
                ),
                10,
                "join job",
            )[0]
            child3 = lab.wait(
                lambda: lab.sql("select child_session_id from job where id=?", (job[0],)),
                10,
                "join child",
            )[0][0]
            lab.wait(
                lambda: (
                    lab.state(child3) and lab.state(child3)[0] == "succeeded" and lab.state(child3)[3] is None
                ),
                15,
                "join child idle succeeded",
            )
            pending = lab.sql("select count(*) from job where id=? and status='running'", (job[0],))[0][0]
            delivered = lab.reports(child3)
            if pending and not delivered:
                prior_idle = lab.state(child3)[2]
                check(
                    lab.sql(
                        "select id from job where session_id=? and kind='shell' and status='running'",
                        (child3,),
                    ),
                    "expected live background job",
                )
                status, resp = lab.api(24131, f"experimental/job/{job[0]}/cancel", method="POST")
                check(status == 204, f"cancel failed: {status} {resp}")
                lab.wait(lambda: lab.reports(child3) and lab.done(24131, child3), 15, "join child done")
                stj = lab.state(child3)
                repj = lab.reports(child3)
                check(stj[2] == prior_idle, "idle history changed after job cancellation")
                check(
                    lab.sql(
                        "select id from session_message where session_id=? and type='synthetic'", (parent3,)
                    )
                    == [(job[1],)],
                    "wrong job receipt",
                )
                out3 = lab.scan(24131)
                itj = lab.item(out3, child3)
                check(
                    stj[0] == "succeeded" and repj and repj[-1][0] == "cancelled",
                    f"join cancel state: {stj} {repj}",
                )
                check(
                    itj and itj["decision"] == "hold" and itj["reason"] == "invalid",
                    f"succeeded/cancelled must be hold/invalid: {itj}",
                )
                print(f"idle-then-cancel OK: state={stj[0]} notice={repj[-1][0]} item={itj}", flush=True)
            else:
                fail(f"idle cancellation not exercised: pending={pending}, delivered={len(delivered)}")
        finally:
            lab.stop_server(server3)

        print("\n== uninstall / disable plugin ==", flush=True)
        lab.write_config([])
        server4 = lab.start_server(24111, "/lab/work")
        try:
            lab.wait_server(24111, server4)
            lab.wait_plugin(24111, False)
            status, body = lab.rpc_raw(24111, {"input": {}})
            check(
                status == 400 and "rpc.unavailable" in json.dumps(body),
                f"RPC still available after uninstall: {status} {body}",
            )
            check(
                lab.state(child) is not None and lab.state(parent) is not None,
                "uninstall changed session rows",
            )
            print(f"uninstall OK: plugin absent, RPC unavailable ({status}), sessions intact", flush=True)
        finally:
            lab.stop_server(server4)

        print("\n== summary ==", flush=True)
        print(
            "PASS: empty scan, strict input, unavailable reasons, success wait, follow-up reset, failure, queued follow-up recovery, running cancel, 429 retry, two directories, idle cancellation, disable after restart",
            flush=True,
        )
        return 0
    except Exception:
        print("\n== failure diagnostics ==", flush=True)
        for p in sorted(Path("/lab").glob("server-*.log")):
            lines = [l for l in p.read_text(errors="replace").splitlines() if "password" not in l.lower()]
            print(f"--- {p.name} ---", flush=True)
            for l in lines[-15:]:
                print(l[:300], flush=True)
        raise
    finally:
        lab.stop_all()
        fake.shutdown()


if __name__ == "__main__":
    sys.exit(main())
