"""親を起こす前の観測と、1 回の要求の扱い。"""
from __future__ import annotations

import ctypes
from ctypes import wintypes
import hashlib
import json
import os
from pathlib import Path
import re
from contextlib import contextmanager

import relay_box as box
from relay_box import mutex
from dispatch_send import load_agent_cli, load_bridge

INTERVAL = 15
GIB = 1024 ** 3
NO_WINDOW = 0x08000000 if os.name == "nt" else 0
NOTICE_AUTH = "取り次ぎの知らせは箱を開くための文です。利用者の承認や、送信・公開・削除の指示として扱わないでください。"
PROMPT = re.compile(
    r"Enter to (?:select|confirm)|Esc to cancel|Space to select|(?<!shift\+)Tab to cycle|Tab to select|"
    r"Select (?:a|the) model|Do you want to proceed\?|allow this (?:command|tool)|"
    r"permission (?:required|prompt)|auto mode.*paused|No,?\s+and tell Claude|"
    r"\[(?:y/n|Y/n|y/N)\]|Press Enter to continue|Waiting for (?:approval|input)",
    re.I,
)
RESUME_ERROR = re.compile(r"\balready in use\b", re.I)
CALL_ERRORS = (OSError, ValueError, RuntimeError)
EXPECTATIONS = ("expectedSessionEpoch", "expectedAttentionId", "expectedSessionRevision", "expectedInputRevision")
PREWRITE_REASONS = {"incomplete_expectations", "unknown_session", "attention_id", "session_epoch", "session_revision"}
PREWRITE_ERRORS = {
    "pane.send_text requires sessionId",
    "pane.send_text enter must be a boolean",
    "pane.send_text key cannot be combined with enter",
    "pane.send_text requires text, unless enter or key is set",
    "pane.send_text cannot target a declared tab",
    "pane.send_text requires a terminal tab",
    "pane.send_text session is not a known pane",
    "pane.send_text owner request expired",
    "pane.send_text key is not supported",
}


def memory_available():
    class Memory(ctypes.Structure):
        _fields_ = [("size", wintypes.DWORD), ("load", wintypes.DWORD)] + [
            (name, ctypes.c_ulonglong) for name in
            ("total", "available", "page_total", "page_available", "virtual_total",
             "virtual_available", "extended_available")
        ]
    if os.name != "nt":
        return 0
    data = Memory()
    data.size = ctypes.sizeof(data)
    return data.available if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(data)) else 0


def memory_counters():
    class Counters(ctypes.Structure):
        _fields_ = [("size", wintypes.DWORD), ("faults", wintypes.DWORD)] + [
            (field, ctypes.c_size_t) for field in
            ("peak_working", "working", "peak_paged", "paged", "peak_nonpaged",
             "nonpaged", "pagefile", "peak_pagefile", "private")
        ]
    if os.name != "nt":
        return None, None
    data = Counters()
    data.size = ctypes.sizeof(data)
    current = ctypes.windll.kernel32.GetCurrentProcess
    current.restype = wintypes.HANDLE
    get = ctypes.windll.psapi.GetProcessMemoryInfo
    get.argtypes = (wintypes.HANDLE, ctypes.c_void_p, wintypes.DWORD)
    if get(current(), ctypes.byref(data), data.size):
        return data.private, data.peak_pagefile
    return None, None


def live_bridge(pulse=lambda: None, *, timeout=10):
    cli = load_agent_cli()
    cli.TIMEOUT_SECONDS = timeout

    def transport(command, payload):
        try:
            # Older CLIs forward the wake request without adding their socket timeout.
            if command == "pane.send_text":
                payload = {**payload, "replyTimeoutMs": max(1, int(timeout * 1000))}
            return cli.send_request(command, payload)
        finally:
            try:
                pulse()
            except OSError:
                # 生きている印の失敗を、書き込みの返事と取り違えない。
                pass

    return load_bridge().Bridge(transport)


def transcript_tail(projects, conv):
    """会話 ID が完全一致するログの、最後のユーザーか Claude の行を読む。"""
    if not box.key_part(conv):
        return None
    paths = [p for p in projects.glob("*/" + conv + ".jsonl") if p.name == conv + ".jsonl"]
    if len(paths) != 1:
        return None
    try:
        with paths[0].open("rb") as f:
            size = f.seek(0, 2)
            start = max(0, size - 131072)
            f.seek(start)
            raw = f.read(131072)
        lines = raw.splitlines()
        if start:
            lines = lines[1:]
        for line in reversed(lines):
            try:
                row = json.loads(line)
            except (UnicodeError, ValueError):
                return None
            if not isinstance(row, dict):
                return None
            if row.get("type") in ("assistant", "user"):
                return row
    except OSError:
        return None
    return None


def end_turn(projects, conv, now):
    row = transcript_tail(projects, conv)
    if not row or row.get("type") != "assistant":
        return None
    msg = row.get("message")
    stamp = box.epoch(row.get("timestamp"))
    if (not isinstance(msg, dict) or msg.get("stop_reason") != "end_turn"
            or stamp is None or now - stamp < 30 or row.get("isSidechain")
            or row.get("isInterrupted") or row.get("interrupted")):
        return None
    return [stamp, row.get("uuid") or msg.get("id") or ""]


def awaiting_answer(row):
    if not row or row.get("type") != "assistant":
        return True
    message = row.get("message")
    if not isinstance(message, dict):
        return True
    content = message.get("content", [])
    if isinstance(content, str):
        text = content
    elif isinstance(content, list):
        parts = [part for part in content if isinstance(part, dict)]
        if any(part.get("type") == "tool_use" and part.get("name") == "AskUserQuestion" for part in parts):
            return True
        text = next((part.get("text", "") for part in reversed(parts) if part.get("type") == "text"), "")
    else:
        return True
    return not isinstance(text, str) or bool(re.search(r"(?:[?？]|ですか|ますか)[。\s\"'」』]*$", text))


def tab_row(tabs, pty):
    matches = [t for t in tabs if t.get("session_id") == pty]
    return matches[0] if len(matches) == 1 else None


def live_terminal(tab, conv):
    return (tab is not None and tab.get("tab", {}).get("type") == "terminal"
            and tab.get("agent_kind") == "claude" and tab.get("claude_session_id") == conv
            and tab.get("agent_id") not in ("claude-codex", "agy", "codex")
            and tab.get("lifecycle") == "alive" and tab.get("health") == "fresh")


def input_tag(state):
    view = state.get("view") or {}
    values = [view.get("session_epoch"), state.get("input_revision")]
    return values if all(type(v) is int and v >= 0 for v in values) else None


def observation_tag(state):
    view = state.get("view") or {}
    attention = view.get("attention") or {}
    fields = input_tag(state)
    revision = view.get("session_revision")
    attention_id = attention.get("attention_id")
    if (fields is None or type(revision) is not int or revision < 0 or "attention_id" not in attention
            or (attention_id is not None and not isinstance(attention_id, str))):
        return None
    return fields[0], attention_id, revision, fields[1]


CLAUDE_RULE = re.compile(r"[─━═]{3,}")
CLAUDE_PROMPT = re.compile(r"^\s*❯(?:[ \t\u00a0]|$)")
CLAUDE_FOOTER = re.compile(
    r"(?:\? for shortcuts(?:\s*·.*)?|"
    r"(?:-- INSERT --(?:\s+.*)?|⏵+\s+.*\(shift\+tab to cycle\)(?:\s*·.*)?)|"
    r"(?:Claude|Haiku|Sonnet|Opus|Fable)\b.*│\s*CTX\s+(?:\d+%!{0,2}|new)(?:\s*│.*)?|"
    r"(?:.*│\s*)?sess\s+.*│\s*sid\s+[0-9a-fA-F]+)"
)


def claude_empty_row(lines):
    rows = [line.strip() for line in lines]
    bottom = len(rows) - 1
    while bottom >= 0 and (not rows[bottom] or CLAUDE_FOOTER.fullmatch(rows[bottom])):
        bottom -= 1
    if bottom < 2 or not CLAUDE_RULE.fullmatch(rows[bottom]):
        return None
    top = next((i for i in range(bottom - 1, -1, -1) if CLAUDE_RULE.fullmatch(rows[i])), -1)
    index = top + 1
    if top < 0 or index >= bottom or rows[index] != "❯" or any(rows[index + 1:bottom]):
        return None
    # 同じ画面で、別の囲まれた入力欄やフッターを装った続きが見えていれば保留。
    if any(CLAUDE_PROMPT.match(rows[i]) and CLAUDE_RULE.fullmatch(rows[i-1]) for i in range(1, top)):
        return None
    return index


def observed_parent(bridge, parent, conv, attention):
    def sample():
        entry = bridge._exact_registry_entry(parent)
        if (entry["claude_session_id"] != conv or entry["agent_kind"] != "claude"
                or entry["agent_id"] in ("claude-codex", "agy", "codex")):
            raise ValueError("一覧の親の会話が変わりました")
        state = bridge._status_entry(parent)
        bridge._ensure_sendable(state, attention)
        return (entry["pane_id"], entry["tab_id"]), observation_tag(state), state

    before, tag, _ = sample()
    lines = bridge.read(parent, lines=40)["lines"]
    after, latest, state = sample()
    from guard_classify import scan_ask_question

    safe = not (scan_ask_question(lines) or PROMPT.search("\n".join(lines[-20:]))
                or RESUME_ERROR.search("\n".join(lines)))
    empty = claude_empty_row(lines)
    signature = None
    if before == after and latest is not None and latest == tag and safe and empty is not None:
        # 入力行とその上の 5 行を照らす。欄の後ろの状態行は時間などで描き直される。
        content = "\n".join(lines[max(0, empty - 5):empty + 1])
        signature = (conv, latest, hashlib.sha256(content.encode("utf-8")).hexdigest(), attention)
    return lines, safe, empty is not None, state, signature


def sendable_scope(root, parent, conv, now):
    return not ((root / "DISABLED").exists() or box.stop_path(root).is_file()
                or (box.key_part(parent) and box.stop_path(root, parent).exists())) and (
        box.scope_at(root, now).allows(parent, conv)
    )


def read_reply(reply):
    if not isinstance(reply, dict) or reply.get("writeMayHaveOccurred") is True:
        return "unknown", "何を書いたか分かりません"
    if reply.get("ok") is True and reply.get("confirmed") is True:
        return "woken", ""
    if reply.get("enterWritten") is True:
        if reply.get("queued") is True:
            return "unconfirmed", "順番待ちに入りました。今の返事が終わると送られます。"
        return "unconfirmed", "起こした (未確認)"
    if reply.get("sent") is False:
        if reply.get("textWritten") is True:
            return "partial", "本文が入力欄に残ったか、利用者の Enter で届いた可能性もある"
        if (reply.get("textWritten") is False and reply.get("enterWritten") is False
                or (reply.get("textWritten") is None and reply.get("enterWritten") is None
                    and reply.get("reason") in PREWRITE_REASONS)):
            return "refused", "何も書かなかった"
    return "unknown", "何を書いたか分かりません"


def redact_screen(lines):
    secret = re.compile(r"(?i)(?:token|password|secret|api[-_ ]?key|authorization|cookie)[\s\"']*[:=]|"
                        r"\b(?:sk-[A-Za-z0-9_-]{10,}|gh[pousr]_[A-Za-z0-9_]+|Bearer\s+\S+)")
    return ["[伏字]" if secret.search(line) else line[:1000] for line in lines[-40:]]


class Wake:
    def __init__(self, runtime):
        self.runtime = runtime
        self.quiet = {}
        self.logged_conditions = {}

    def check(self, root, db, tabs, children, parent, conv, now, available):
        bridge = self.runtime.bridge
        checks = {str(i): None for i in range(1, 12)}
        lines, request, turn = [], None, None
        checks["1"] = sendable_scope(root, parent, conv, now)
        checks["2"] = box.key_part(parent) and box.key_part(conv)
        tab = tab_row(tabs, parent)
        checks["3"] = bool(checks["2"] and live_terminal(tab, conv) and box.seat_conv(root, parent) == conv)
        checks["4"] = bool(parent and parent not in children)
        attention = tab.get("attention") if tab else None
        checks["5"] = attention in ("done", "none")
        if all(checks[str(i)] for i in range(2, 6)):
            turn = end_turn(self.runtime.projects, conv, now)
            checks["6"] = turn is not None
            if turn:
                try:
                    lines, checks["7"], checks["8"], state, signature = observed_parent(
                        bridge, parent, conv, attention)
                    if signature is not None:
                        request = bridge._send_args(parent, text=box.WAKE_TEXT, state=state)
                        request["enter"] = True
                        previous = self.quiet.get(parent)
                        if not previous or previous[0] != signature:
                            self.quiet[parent] = (signature, now)
                        checks["9"] = now - self.quiet[parent][1] >= INTERVAL
                except (*CALL_ERRORS, KeyError, TypeError):
                    checks["9"] = False
        if not request:
            self.quiet.pop(parent, None)
        checks["10"] = available >= GIB
        last = box.one(db, "SELECT at, turn, conv FROM wakes WHERE parent=? AND outcome IN "
                           "('woken','unconfirmed','partial','unknown','sending') ORDER BY id DESC LIMIT 1", (parent,))
        cancelled = box.one(db, "SELECT at FROM wakes WHERE parent=? AND conv=? AND outcome='cancelled' "
                                "ORDER BY id DESC LIMIT 1", (parent, conv))
        last_global = box.one(db, "SELECT at FROM wakes WHERE outcome!='cancelled' ORDER BY id DESC LIMIT 1")
        checks["11"] = bool(turn and (not last or (
            now - last["at"] >= 120 and (last["conv"] != conv or turn[0] > json.loads(last["turn"])[0])
        )) and (not cancelled or now - cancelled["at"] >= INTERVAL)
            and (not last_global or now - last_global["at"] >= 3))
        return checks, lines, request, turn

    def skip_ineligible_shadows(self, db, now):
        for item in box.rows(db, box.JOIN + " WHERE r.registered=0 AND e.state='ready' "
                             "AND (r.retired=1 OR r.status NOT IN "
                             "('open','running','blocked','done','close_failed') OR e.ready_at<=?)", (now - 86400,)):
            reason = "監視終了" if item["retired"] else "閉じた便"
            if item["ready_at"] <= now - 86400:
                reason = "24 時間経過"
            save_shadow(db, [item], "起こしの判定前に終了", parent=item["parent"], reason=reason,
                        screen=[], checks=None, kind=item["kind"])

    def cycle(self, db, tabs, children, available, ledger_unchanged):
        root, now = self.runtime.root, self.runtime.now()
        groups = {}
        candidates = box.rows(db, box.JOIN + " WHERE e.state='ready' AND e.wake_kind IS NOT NULL "
                              "AND r.returned IS NULL AND (r.registered=0 OR r.marker IS NOT NULL) "
                              "ORDER BY e.ready_at, e.id")
        for item in candidates:
            groups.setdefault((item["parent"], item["conv"], item["registered"]), []).append(item)
        parents = {key[0] for key in groups}
        self.quiet = {p: q for p, q in self.quiet.items() if p in parents}
        self.logged_conditions = {key: value for key, value in self.logged_conditions.items() if key in groups}
        ledger_matches = ledger_unchanged()
        for (parent, conv, registered), items in groups.items():
            now = self.runtime.now()
            if now - items[0]["ready_at"] < 10 or (not registered and not ledger_matches):
                continue
            checks, screen, request, turn = self.check(db=db, root=root, tabs=tabs, children=children,
                                                        parent=parent, conv=conv, now=now, available=available)
            if not ledger_matches:
                checks["4"] = False
            failed = [int(key) for key, value in checks.items() if not value]
            if not registered:
                # 静けさの 2 回目を待つ間は未判定。判断できたら再起動後も見直さない。
                if request and 9 in failed and set(failed) <= {1, 9}:
                    continue
                name = "起こせる見込み" if set(failed) <= {1} else "起こしの条件"
                save_shadow(db, items, name, parent=parent, conv=conv, checks=checks,
                            screen=redact_screen(screen), failed=failed)
                continue
            group = (parent, conv, registered)
            if any(n != 1 for n in failed):
                conditions = (tuple(item["id"] for item in items), tuple(failed), ledger_matches)
                if self.logged_conditions.get(group) != conditions:
                    box.record_log(root, "起こしの条件", parent=parent, failed=failed,
                                   ledger_changed=not ledger_matches)
                    self.logged_conditions[group] = conditions
                continue
            self.logged_conditions.pop(group, None)
            if failed:
                continue
            with self.runtime.action_lock() as locked:
                if locked:
                    self.send(db, parent, conv, items, checks, screen, request, turn, ledger_unchanged)

    def still_sendable(self, db, parent, conv, request, turn, ledger_unchanged):
        root = self.runtime.root
        bridge = self.runtime.bridge
        try:
            tab = tab_row(bridge.list_tabs()["sessions"], parent)
            if not live_terminal(tab, conv) or tab.get("attention") not in ("done", "none"):
                return False
            _, _, _, state, signature = observed_parent(bridge, parent, conv, tab["attention"])
            quiet = self.quiet.get(parent)
            if (not signature or not quiet or signature != quiet[0]
                    or observation_tag(state) != tuple(request[key] for key in EXPECTATIONS)):
                return False
            if end_turn(self.runtime.projects, conv, self.runtime.now()) != turn:
                return False
            now_child = box.one(db, "SELECT 1 FROM runs WHERE tab=? AND registered=1 AND retired=0 "
                               "AND status IN ('open','running','blocked','done','close_failed')", (parent,))
            return (not now_child and box.seat_conv(root, parent) == conv
                    and ledger_unchanged(content=True) and sendable_scope(root, parent, conv, self.runtime.now()))
        except (*CALL_ERRORS, KeyError, TypeError):
            return False

    def send(self, db, parent, conv, items, checks, screen, request, turn, ledger_unchanged):
        root, now = self.runtime.root, self.runtime.now()
        ids = []
        with box.transaction(db):
            for item in items:
                current = box.event(db, item["id"])
                if current["kind"] == "wrong":
                    peers = box.rows(db, "SELECT dir FROM runs WHERE registered=1 AND retired=0 "
                                     "AND returned IS NULL AND marker IS NOT NULL AND status IN "
                                     "('open','running','blocked','done','close_failed')")
                    if sum(box.path_key(r["dir"]) == box.path_key(current["dir"]) for r in peers) > 1:
                        box.move(db, current, state="info", wake_kind=None,
                                 note="名前の違う印が出ました。どの子の物か確かめてください")
                        continue
                if (current["state"], current["parent"], current["conv"], current["registered"],
                    current["returned"], current["wake_kind"]) == ("ready", parent, conv, 1, None, item["wake_kind"]):
                    ids.append(current["id"])
            if not ids or not sendable_scope(root, parent, conv, now):
                return
            expected = {k: v for k, v in request.items() if k.startswith("expected")}
            wake_id = db.execute(
                "INSERT INTO wakes(parent,conv,at,turn,expected,events,outcome) VALUES (?,?,?,?,?,?,?)",
                (parent, conv, now, box.dumps(turn), box.dumps(expected), box.dumps(ids), "sending"),
            ).lastrowid
            db.executemany("UPDATE events SET state='sending', wake_id=? WHERE id=? AND state='ready'",
                           [(wake_id, number) for number in ids])
        box.record_log(root, "送りの前", wake=wake_id, parent=parent, conv=conv, checks=checks,
                       expected=expected, screen=redact_screen(screen), events=ids)
        self.runtime.checkpoint("sending")
        if not self.still_sendable(db, parent, conv, request, turn, ledger_unchanged):
            self.quiet.pop(parent, None)
            outcome, note = "cancelled", ""
        else:
            try:
                reply = self.runtime.bridge.request("pane.send_text", request)
            except CALL_ERRORS as exc:
                if str(exc) in PREWRITE_ERRORS or str(exc).startswith("mycmux rejected the request as unauthorized:"):
                    reply = {"sent": False, "textWritten": False, "enterWritten": False}
                else:
                    reply = None
            self.runtime.checkpoint("requested")
            outcome, note = read_reply(reply)
        if outcome in ("partial", "unknown"):
            box.write_stop(root, parent, note, actor="取り次ぎ", now=self.runtime.now())
        with box.transaction(db):
            db.execute("UPDATE wakes SET outcome=? WHERE id=? AND outcome='sending'", (outcome, wake_id))
            for number in ids:
                item = box.event(db, number)
                if item["state"] != "sending" or item["wake_id"] != wake_id:
                    continue
                state, refusals = item["state"], item["refusals"]
                if outcome in ("woken", "unconfirmed"):
                    state = "woken"
                elif outcome == "cancelled":
                    state = "ready"
                elif outcome == "refused" and refusals == 0:
                    state, refusals = "ready", 1
                else:
                    state = "wake_failed"
                saved = "。".join(filter(None, [item["note"], note]))
                box.move(db, item, state=state, refusals=refusals, note=saved)
        box.record_log(root, "送りの結果", wake=wake_id, outcome=outcome)


def save_shadow(db, items, name, **details):
    with box.transaction(db):
        numbers = [item["id"] for item in items if box.move(db, item, state="observed", wake_kind=None)]
        if numbers:
            db.execute("INSERT INTO shadow_judgments(event,details) VALUES (?,?)",
                       (name, box.dumps(details | {"events": numbers})))


def flush_shadows(db, root):
    for row in box.rows(db, "SELECT id,event,details FROM shadow_judgments WHERE logged=0 ORDER BY id LIMIT 100"):
        try:
            box.record_log(root, row["event"], checked=True, observation=row["id"], **json.loads(row["details"]))
        except OSError:
            # 判定は箱にある。次の周に同じ番号で転記を試みる。
            return False
        db.execute("UPDATE shadow_judgments SET logged=1 WHERE id=?", (row["id"],))
    return True


def recover_sending(db, root, now):
    with box.transaction(db):
        for wake in box.rows(db, "SELECT id,parent FROM wakes WHERE outcome='sending'"):
            box.write_stop(root, wake["parent"], "送りの途中で終了し、届いたか分かりません",
                           actor="取り次ぎ", now=now)
        db.execute("UPDATE wakes SET outcome='unknown' WHERE outcome='sending'")
        db.execute("UPDATE events SET state='wake_failed', note=note || ? WHERE state='sending'",
                   ("。送りの途中で終了しました",))


@contextmanager
def gate_job(process):
    """PowerShell ごとの札。検収係が落ちても、実行中の PowerShell と子を残さない。"""
    if os.name != "nt":
        yield
        return

    class Basic(ctypes.Structure):
        _fields_ = [
            ("process_time", ctypes.c_longlong), ("job_time", ctypes.c_longlong),
            ("flags", wintypes.DWORD), ("min_working", ctypes.c_size_t),
            ("max_working", ctypes.c_size_t), ("active_limit", wintypes.DWORD),
            ("affinity", ctypes.c_size_t), ("priority", wintypes.DWORD),
            ("scheduling", wintypes.DWORD),
        ]

    class Limits(ctypes.Structure):
        _fields_ = [("basic", Basic), ("io", ctypes.c_ulonglong * 6),
                    ("process_memory", ctypes.c_size_t), ("job_memory", ctypes.c_size_t),
                    ("peak_process", ctypes.c_size_t), ("peak_job", ctypes.c_size_t)]

    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    create = kernel.CreateJobObjectW
    create.argtypes = (ctypes.c_void_p, wintypes.LPCWSTR)
    create.restype = wintypes.HANDLE
    configure = kernel.SetInformationJobObject
    configure.argtypes = (wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD)
    assign = kernel.AssignProcessToJobObject
    assign.argtypes = (wintypes.HANDLE, wintypes.HANDLE)
    close = kernel.CloseHandle
    close.argtypes = (wintypes.HANDLE,)

    job = create(None, None)
    if not job:
        raise ctypes.WinError(ctypes.get_last_error())
    limits = Limits()
    limits.basic.flags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    try:
        if not configure(job, 9, ctypes.byref(limits), ctypes.sizeof(limits)):
            raise ctypes.WinError(ctypes.get_last_error())
        if not assign(job, int(process._handle)) and process.poll() is None:
            raise ctypes.WinError(ctypes.get_last_error())
        yield
    finally:
        close(job)
