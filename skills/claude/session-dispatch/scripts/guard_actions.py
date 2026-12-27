"""Guard side effects, optimistic input guards, durable audit and local alerts."""
from __future__ import annotations
import base64
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import uuid
from datetime import datetime, timezone
from dataclasses import asdict

import dispatch_ledger as ledger
from dispatch_send import load_bridge, load_agent_cli, build_expectations
from guard_classify import (classify, current_input_line, input_body, pending_matches,
                           screen_fingerprint, scan_ask_question)

SEND_TIMEOUT_SECONDS = 10.0
DEFAULT_ROOT = Path.home() / ".claude" / "dispatch" / "guard"
#: Escalations the ops entry gate refused. Written so a rejected card is
#: visible instead of silently gone; read by ~/.claude/scripts/ask-inject.py.
UNDELIVERED_NAME = "undelivered.jsonl"
#: Ceiling for any append-only file this module writes. 8 MiB is about two
#: days of the pre-fix guard.log; after the terminal gate it is months.
MAX_LOG_BYTES = 8 * 1024 * 1024
OPS = Path.home() / ".claude" / "ops" / "ops_common.py"
#: Classes whose subject is the operator, not a worker: an idle draft is text
#: the operator typed, and an unreadable idle screen on a tab they opened is a
#: tab they are looking at. On a tab that was never dispatched these say nothing
#: a human does not already know, so they are logged and not carded. Blockers
#: that a human genuinely cannot see coming (login_required above all) stay
#: carded whoever owns the tab.
OPERATOR_OWNED_CLASSES = {"human_draft_idle", "unclassified_idle"}
DENY_TEXT = "\u3053\u306e\u64cd\u4f5c\u306f\u6bcd\u8266\u306e\u627f\u8a8d\u304c\u8981\u308b\u3002\u4ee3\u66ff\u624b\u6bb5\u3067\u7d9a\u884c\u3057\u3001\u7121\u7406\u306a\u3089 DONE.md \u306e\u672a\u89e3\u6c7a\u30fb\u8981\u5224\u65ad\u306b\u66f8\u3051"
NUDGE_TEXT = "\u7d9a\u884c\u305b\u3088\u3002\u5b8c\u4e86\u306a\u3089 DONE.md\u3001\u5224\u65ad\u304c\u8981\u308b\u306a\u3089 ask \u30ab\u30fc\u30c9\u3002\u9ed9\u3063\u3066\u6b62\u307e\u308b\u306e\u306f\u5951\u7d04\u9055\u53cd"

def root_path():
    return Path(os.environ.get("DISPATCH_GUARD_DIR", str(DEFAULT_ROOT)))

def stamp():
    return datetime.now(timezone.utc).isoformat()

def read_json(path, default=None):
    try:
        return json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return default

def atomic_json(path, data):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + "." + str(os.getpid()) + ".tmp")
    with tmp.open("w", encoding="utf-8", newline="\n") as stream:
        json.dump(data, stream, ensure_ascii=False, indent=2)
        stream.flush()
        os.fsync(stream.fileno())
    assert "\ufffd" not in tmp.read_text(encoding="utf-8")
    os.replace(tmp, path)

def rotate_if_large(path, limit=MAX_LOG_BYTES):
    """Roll a log over instead of letting it grow without bound.

    Nothing in this skill capped any file it wrote: on 2026-09-09 guard.log
    had reached 3.4 MB in a day and ledger.jsonl 4.8 MB. One generation is
    enough here -- the point is a ceiling, not history.
    """
    path = Path(path)
    try:
        if path.exists() and path.stat().st_size >= limit:
            os.replace(path, path.with_name(path.name + ".1"))
    except OSError:
        pass


def append_json_capped(path, data, keep=50):
    """Append, then keep only the newest `keep` rows.

    For files whose reader only wants the tail. once_requests.jsonl is read
    in full about twice a second by the supervisor wait loop, which only
    looks at the last row, and nothing ever trimmed it.
    """
    append_json(path, data)
    path = Path(path)
    try:
        rows = list(json_rows(path))
        if len(rows) > keep:
            tmp = path.with_name(path.name + "." + str(os.getpid()) + ".tmp")
            body = "".join(json.dumps(row, ensure_ascii=False) + chr(10) for row in rows[-keep:])
            tmp.write_text(body, encoding="utf-8", newline=chr(10))
            os.replace(tmp, path)
    except (OSError, ValueError):
        pass


def append_json(path, data):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    rotate_if_large(path)
    raw = (json.dumps(data, ensure_ascii=False) + "\n").encode("utf-8")
    assert b"\xef\xbf\xbd" not in raw
    # One append write; readers ignore an incomplete trailing line.
    fd = os.open(path, os.O_APPEND | os.O_CREAT | os.O_WRONLY, 0o600)
    try:
        os.write(fd, raw)
        os.fsync(fd)
    finally:
        os.close(fd)

def json_rows(path):
    try:
        with Path(path).open(encoding="utf-8") as stream:
            for line in stream:
                try:
                    row = json.loads(line)
                    if isinstance(row, dict):
                        yield row
                except ValueError:
                    continue
    except FileNotFoundError:
        return

def register_pending(session_id, text, *, slug=None, input_revision_after=None,
                     session_epoch=None, origin="dispatch_send", root=None, expected_conversation=None, **extra):
    row = dict(id=uuid.uuid4().hex, session_id=session_id, slug=slug, text=text,
               ts=stamp(), created_at=time.time(), input_revision_after=input_revision_after,
               session_epoch=session_epoch, origin=origin, **extra)
    if expected_conversation is not None:
        row["expected_conversation"] = expected_conversation
    append_json((root or root_path()) / "pending_sends.jsonl", row)
    return row

def pending_by_session(root):
    entries = {}
    for row in json_rows(Path(root) / "pending_sends.jsonl"):
        if not row.get("session_id"):
            continue
        if row.get("resolved_id"):
            previous = entries.get(row["session_id"])
            if previous and previous.get("id") == row["resolved_id"]:
                entries.pop(row["session_id"], None)
        elif row.get("text"):
            entries[row["session_id"]] = row
    return entries

def resolve_pending(root, pending, reason):
    append_json(Path(root) / "pending_sends.jsonl", {
        "session_id": pending["session_id"], "resolved_id": pending["id"],
        "ts": stamp(), "reason": reason})

def observe_delivery(bridge, session, baseline, *, transcript_mtime=None,
                     before_mtime=None, timeout=20, sleep=time.sleep, clock=time.monotonic):
    deadline = clock() + timeout
    interval = 0.2
    # The session was already resolved before writing. Poll only that PTY.
    status = getattr(bridge, "_status_entry", bridge.status)
    read = getattr(bridge, "_read_screen", bridge.read)
    initial = load_bridge().state_transition_signature(baseline)
    epoch = baseline.get("view", {}).get("session_epoch")
    last = {"delivered_confirmed": False, "reason": "No empty composer and transition observed"}
    while True:
        try:
            state = status(session)
            if state["view"].get("session_epoch") != epoch:
                return {"delivered_confirmed": False, "reason": "Session epoch changed"}
            lines = read(session, lines=40)["lines"]
            empty = input_body(current_input_line(lines)) == ""
            transition = load_bridge().state_transition_signature(state) != initial
            mtime = transcript_mtime() if transcript_mtime else None
            growth = mtime is not None and (before_mtime is None or mtime > before_mtime)
            last = {"delivered_confirmed": empty and (transition or growth),
                    "input_empty": empty, "state_transition": transition, "transcript_growth": growth,
                    "input_revision_after": state.get("input_revision"),
                    "session_epoch": state["view"].get("session_epoch")}
            if last["delivered_confirmed"]:
                return last
        except (RuntimeError, OSError, KeyError):
            pass
        remaining = deadline - clock()
        if remaining <= 0:
            return last
        sleep(min(interval, remaining))
        if clock() >= deadline:
            return last
        interval = min(1.0, interval * 2)

def hidden_kwargs():
    return {"creationflags": subprocess.CREATE_NO_WINDOW} if os.name == "nt" else {}

def toast(cls, timeout=5):
    if timeout <= 0:
        return False
    # Text is XML escaped by using a fixed safe class identifier only.
    safe = "".join(c for c in cls if c.isalnum() or c in "_-")
    code = r"""
[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType=WindowsRuntime] > $null
[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType=WindowsRuntime] > $null
$xml = New-Object Windows.Data.Xml.Dom.XmlDocument
$xml.LoadXml('<toast><visual><binding template="ToastGeneric"><text>Dispatch guard</text><text>CLASS needs attention</text></binding></visual></toast>')
[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('DispatchGuard').Show([Windows.UI.Notifications.ToastNotification]::new($xml))
""".replace("CLASS", safe)
    try:
        return subprocess.run(["powershell", "-NoProfile", "-EncodedCommand",
            base64.b64encode(code.encode("utf-16-le")).decode("ascii")],
            capture_output=True, timeout=timeout, **hidden_kwargs()).returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        return False

STATE_CHANGED = "state-changed"  # result["skipped"] of an action the ledger refused because the run changed

class Actions:
    def __init__(self, bridge, *, root=None, ledger_path=ledger.DEFAULT_LEDGER,
                 input_scope="all", alert=None, now=time.time):
        self.bridge = bridge
        self.root = Path(root or root_path())
        self.ledger_path = Path(ledger_path)
        self.input_scope = input_scope
        self.alert = alert
        self.now = now
        self.dispatch = None
        self.session = None
        self.expected_observation = None
        self.lease_check = lambda: True
        self.alert_queue = []
        self.cycle_deadline = None
        self.send_deadline = None

    @property
    def deadline(self):
        if self.send_deadline is None:
            return self.cycle_deadline
        if self.cycle_deadline is None:
            return self.send_deadline
        return min(self.cycle_deadline, self.send_deadline)

    def remaining(self, limit):
        if self.deadline is None:
            return limit
        return min(limit, max(0.0, self.deadline - time.monotonic()))

    def begin_cycle(self):
        self.alert_queue = []

    def audit(self, event, **details):
        """Guard trail goes to guard.log only.

        It used to be mirrored into the dispatch ledger, which made the guard
        feed the file it re-parses every cycle: 6,829 of 7,687 rows on
        2026-09-09 were guard audit rows. Worse than the size, the mirrored
        rows changed what the ledger says about a session -- both
        ask-inject.py and dispatch-child-guard.py decide "is this a dispatch
        child" from the last status seen for a pane session id, so a
        fallback-inline audit row could make a live child read as not-a-child.
        State transitions still go to the ledger; they are written explicitly
        by mark_lost and by the reconcile branch in dispatch_guard.py.
        """
        row = dict(ts=stamp(), at=self.now(), session_id=self.session,
                   slug=self.dispatch.slug if self.dispatch else None, event=event, **details)
        append_json(self.root / "guard.log", row)
        return row

    def allowed(self):
        return self.lease_check() and (self.input_scope == "all" or bool(self.dispatch and self.dispatch.get("guard_canary")))

    def validate_screen(self, session):
        state = self.bridge.status(session)
        lines = self.bridge.read(session, lines=40)["lines"]
        if self.expected_observation is not None:
            old = self.expected_observation
            if (old.state_view.get("session_epoch") != state["view"].get("session_epoch")
                or old.state_view.get("input_revision") != state.get("input_revision")
                or old.state_view.get("session_revision") != state["view"].get("session_revision")
                or old.state_view.get("attention", {}).get("attention_id") != state["view"].get("attention", {}).get("attention_id")
                or screen_fingerprint(old.screen_lines) != screen_fingerprint(lines)):
                raise RuntimeError("Screen, epoch or input changed before action")
        return state, lines

    def bound_write(self, args):
        # A socket timeout alone cannot cancel a paste already waiting in the app.
        wall = time.time()
        remaining = self.remaining(SEND_TIMEOUT_SECONDS)
        if not remaining:
            raise TimeoutError("Guard send expired before write")
        if self.send_deadline is not None:
            args["guardDeadlineMs"] = int((wall + remaining) * 1000)

    def guarded_write(self, session, *, key=None, text="", expected_state=None, expected_conversation=None):
        if not self.allowed():
            raise RuntimeError("Input disabled outside acceptance canaries")
        state = self.bridge.status(session)
        if expected_state is not None:
            for name in ("session_epoch", "session_revision"):
                if state["view"].get(name) != expected_state["view"].get(name):
                    raise RuntimeError("Canonical state changed before write")
            if state.get("input_revision") != expected_state.get("input_revision"):
                raise RuntimeError("Input changed before write")
            if state["view"].get("attention") != expected_state["view"].get("attention"):
                raise RuntimeError("Attention changed before write")
        exp = build_expectations({"sessions": [state]}, session)
        args = {"sessionId": session, "text": text, "enter": False,
                "expectedSessionEpoch": exp["expect_epoch"],
                "expectedAttentionId": exp["expect_attention_id"],
                "expectedSessionRevision": exp["expect_revision"],
                "expectedInputRevision": exp["expect_input_revision"]}
        if expected_conversation is not None:
            args["expectedAgentSessionId"] = expected_conversation
        if key:
            args["key"] = key
        self.audit("guard:input-request", kind="key" if key else "text",
                   key=key, text_length=len(text), expectations=exp)
        self.bound_write(args)
        result = self.bridge.request("pane.send_text", args)
        self.audit("guard:input-result", result=result)
        return result

    def press_key(self, session, key):
        state, _ = self.validate_screen(session)
        return self.guarded_write(session, key=key, expected_state=state)

    def answer_digit(self, session, n):
        if str(n) not in list("123456789y"):
            raise ValueError("Expected one digit or startup y")
        state, _ = self.validate_screen(session)
        return self.guarded_write(session, text=str(n), expected_state=state)

    def audited_bridge(self):
        original = self.bridge.request
        writes = []
        def request(cmd, args):
            if cmd == "pane.send_text":
                if not self.allowed():
                    raise RuntimeError("Input disabled outside acceptance canaries")
                # Bridge supplies all four on every constituent write, including multiSelect.
                assert all(k in args for k in ("expectedSessionEpoch", "expectedAttentionId",
                           "expectedSessionRevision", "expectedInputRevision"))
                self.audit("guard:input-request", kind="key" if args.get("key") else "text",
                           key=args.get("key"), text_length=len(args.get("text") or ""),
                           expectations={k: v for k, v in args.items() if k.startswith("expected")})
                self.bound_write(args)
                attempt = {"payload": dict(args)}
                writes.append(attempt)
                result = original(cmd, args)
                attempt["response"] = result
                self.audit("guard:input-result", result=result)
                return result
            # The guard transport reads the deadline from Actions for each request.
            read_deadline = bridge.request_deadline
            if read_deadline is None:
                return original(cmd, args)
            previous = self.send_deadline
            try:
                self.send_deadline = read_deadline
                return original(cmd, args)
            finally:
                self.send_deadline = previous
        bridge = load_bridge().Bridge(request, sleep=time.sleep, clock=time.monotonic)
        bridge.guard_writes = writes
        return bridge

    def answer_verified_ask(self, session):
        state, lines = self.validate_screen(session)
        ask = scan_ask_question(lines)
        if not ask or any(o["current"] and o["role"] == "typeSomething" for o in ask["options"]):
            return self.escalate(session, "ask_dialog", "Free-text option needs a human")
        module = load_bridge()
        support = getattr(module, "_support", None)
        if not self.dispatch or not all(callable(getattr(support, key, None)) for key in (
                "read_ask_transcript", "bind_ask_questions", "ask_action_problem", "review_selection")):
            return self.escalate(session, "ask_dialog", "Ask verification unavailable")

        # Resolve only the ledger's child, never the newest file in its project.
        from dispatch_guard import transcript_path
        tabs = [t for t in self.bridge.list_tabs()["sessions"] if t["session_id"] == session]
        if (len(tabs) != 1 or tabs[0].get("agent_kind") != "claude"
                or self.dispatch.get("tab_session_id") != session):
            raise RuntimeError("Ask child identity changed")
        tab = tabs[0]
        path = transcript_path(self.dispatch, tab)
        if not path or (tab.get("claude_session_id") and path.stem != tab["claude_session_id"]):
            raise RuntimeError("Ask transcript unavailable")
        item = support.read_ask_transcript(path)
        if item["state"] != "pending":
            raise RuntimeError("Ask is not pending")
        view = state["view"]
        attention = view["attention"]
        target = dict(tab_id=tab["tab"]["id"], epoch=view["session_epoch"], input_revision=state["input_revision"],
                      attention_id=attention["attention_id"], sources=attention.get("sources"),
                      tool_id=item["id"], questions=item["questions"], transcript=str(path))
        if support.ask_action_problem(lines, target):
            raise RuntimeError("Cannot bind the Ask frame")
        bound = support.scan_ask_question(lines, keep_answer_rows=True, _evidence=True)
        support.bind_ask_questions(bound, item["questions"])
        top = support.frame_start(lines, bound)
        if top is None or (not target["attention_id"] and any(row.strip() for row in lines[:top])):
            raise RuntimeError("Unverified background history")

        # The guard may submit only its own verified sequence, even across cycles.
        fingerprint = support.ask_fingerprint(ask)
        key = support.ask_fingerprint([session, target["tab_id"], target["epoch"], item["id"]])
        step = self.root / "ask-steps" / (key + ".json")
        anchor = support.ask_fingerprint([target["attention_id"], item["questions"]])
        history = []
        if step.exists():
            saved = read_json(step)
            if (not isinstance(saved, dict) or saved.get("anchor") != anchor
                    or saved.get("revision") != target["input_revision"] or saved.get("next") != fingerprint):
                raise RuntimeError("Unconfirmed or changed Ask step")
            history = saved["choices"]
        if ask["kind"] == "review":
            answers = bound["review_answers"]
            if len(history) != len(answers) or len(answers) != len(item["questions"]):
                raise RuntimeError("Missing guard answer history")
            for source, (label, answer), proof in zip(item["questions"], answers.items(), history):
                rows = bound.get("review_answer_rows", {}).get(label, [answer])
                numbers, value = support.review_selection(rows, source)
                if not numbers or proof != support.ask_fingerprint([numbers, value]):
                    raise RuntimeError("Guard answer history differs")
        else:
            pos = bound["_bound_position"]
            if pos != len(history):
                raise RuntimeError("Missing guard answer history")
            option = next(o for o in bound["options"] if o["role"] == "option")
            index = option["index"]
            answers = {item["questions"][pos]["question"]: [index] if ask["multi_select"] else index}
            history.append(support.ask_fingerprint([[index], option["label"]]))
            self.audit("guard:ask-choice", question=ask["question"], selected=option["label"])

        bridge = self.audited_bridge()
        atomic_json(step, {"blocked": True})
        try:
            return bridge.answer_ask(session, answers, expected_fingerprint=fingerprint, expected_target=target)
        except module.BridgeError as exc:
            if (ask["kind"] == "tabbed" and exc.ask_stage == "next" and exc.advanced_fingerprint
                    and type(exc.advanced_input_revision) is int
                    and exc.advanced_input_revision > target["input_revision"]):
                atomic_json(step, dict(anchor=anchor, choices=history, revision=exc.advanced_input_revision,
                                       next=exc.advanced_fingerprint))
                return {"observed": True, "result": "advanced"}
            raise

    def send_text(self, session, text, *, expected_conversation=None):
        deadline = time.monotonic() + self.remaining(SEND_TIMEOUT_SECONDS)
        state, lines = self.validate_screen(session)
        if input_body(current_input_line(lines)) != "":
            raise RuntimeError("No empty, identifiable input area")
        bridge = self.audited_bridge()
        result = bridge.send(text, session_id=session, expected_state=state,
            expected_conversation=expected_conversation,
            expected_attention=state["view"]["attention"]["kind"], deadline=deadline)
        if (result.get("text_written") is True and result.get("result") not in {"observed_delivered", "queued", "stale_target"}
                and bridge.guard_writes and load_bridge().accepted_write(bridge.guard_writes[0].get("response"))):
            last = bridge.guard_writes[-1]
            response = last.get("response")
            refused = isinstance(response, dict) and response.get("sent") is False
            revision = last["payload"]["expectedInputRevision"] + (0 if refused else 1)
            register_pending(session, text, slug=self.dispatch.slug if self.dispatch else None,
                origin="guard", root=self.root, input_revision_after=revision,
                session_epoch=state["view"]["session_epoch"], baseline=state,
                expected_conversation=expected_conversation)
            result["guard_pending"] = True
        return result

    def known_to_ledger(self, session):
        """Whether this tab was ever dispatched, whatever its status is now.

        Not the same question as "did this cycle load a dispatch record": a tab
        already marked lost drops out of the live set but is still a child, and
        must keep its right to be re-reported on the 30 minute cadence.
        """
        try:
            for row in json_rows(self.ledger_path):
                for key in ("tab_session_id", "tabSessionId"):
                    if row.get(key) == session:
                        return True
        except OSError:
            return True
        return False

    def escalate(self, session, cls, detail):
        if cls in OPERATOR_OWNED_CLASSES and self.dispatch is None and not self.known_to_ledger(session):
            # A tab that appears in no ledger row is one the operator opened by
            # hand. Its half-typed input is not a stalled child, and the card can
            # only name the tab by an id nobody recognises ("manual-98f4f470 の
            # human_draft_idle をどうしますか？"): 31 of the 109 cards ever raised
            # were of that shape and every one was withdrawn as not blocking.
            # Keep the evidence in the log, drop the interruption.
            append_json(self.root / "escalations.jsonl",
                dict(ts=stamp(), at=self.now(), session_id=session, cls=cls,
                     slug="manual-" + session[-8:], detail=detail, carded=False,
                     skip_reason="unowned_tab"))
            self.audit("guard:escalate-unowned", cls=cls, session=session)
            return {"escalated": False, "unowned": True}
        previous = [r for r in json_rows(self.root / "escalations.jsonl")
                    if r.get("session_id") == session and r.get("cls") == cls]
        if previous and self.now() - previous[-1].get("at", 0) < 1800:
            return {"escalated": False, "deduplicated": True}
        row = dict(ts=stamp(), at=self.now(), session_id=session, cls=cls,
                   slug=self.dispatch.slug if self.dispatch else "manual-" + session[-8:],
                   detail=detail, dispatch=self.dispatch)
        # Reserve each event durably; the cycle has exactly one grouped card.
        append_json(self.root / "escalations.jsonl", {k: v for k, v in row.items() if k != "dispatch"})
        self.alert_queue.append(row)
        return {"escalation_queued": True}

    def flush_escalations(self):
        queue, self.alert_queue = self.alert_queue, []
        if not queue:
            return {"cards": 0, "events": 0}
        if not self.lease_check():
            return {"cards": 0, "events": len(queue), "suppressed": "lease_changed"}
        first = queue[0]
        cls = first["cls"]
        summary = ", ".join(f"{row['slug']} ({row['cls']})" for row in queue[:3])
        if len(queue) > 3:
            summary += f"; 他 {len(queue) - 3} 件は guard/escalations.jsonl"
        evidence = first["detail"].replace("\n", " ")[:36]
        detail = f"{len(queue)} 件: " + summary + f" / {evidence}"
        # ops_common の ask 検証は「。？? の合計 <= 1 かつ末尾が疑問符」。句点を挟むと
        # question_sentences で弾かれて enqueue exit=2 になる (2026-09-08 に 52 件全滅)。
        question = f"{first['slug'][:32]} の {cls} をどうしますか？"
        labels = (["台帳を lost にする", "放置"] if cls in {"tab_gone", "pty_dead"} else
                  ["認証を確認する", "保留する"] if cls == "login_required" else
                  ["入力内容を確認", "書きかけを保持"] if cls == "human_draft_idle" else
                  ["停滞箇所を確認", "保留する"])
        card = {
            "title": "guard: " + cls + (f" +{len(queue)-1}" if len(queue) > 1 else ""),
            "question": question[:120], "detail": detail,
            "options": [{"label": label, "recommended": i == 0} for i, label in enumerate(labels)],
            "recommendation_reason": "自動回復ができない状態のため",
            "blocking_reason": "人の判断が必要なため",
            "decision_class": "owner_judgment"}
        path = None
        if self.alert is not None:
            result = self.alert(card)
        else:
            path = self.root / ("card-" + uuid.uuid4().hex + ".json")
            atomic_json(path, card)
            try:
                timeout = self.remaining(10)
                if not timeout:
                    raise TimeoutError("No time left to enqueue alert")
                proc = subprocess.run([sys.executable, "-X", "utf8", str(OPS), "enqueue",
                    "--kind", "ask", "--source", "guard:" + cls, "--session-id", first["session_id"],
                     "--dispatch-slug", first["slug"] if first["dispatch"] else "-", "--card-file", str(path)],
                    capture_output=True, text=True, encoding="utf-8", timeout=timeout, **hidden_kwargs())
                result = {"enqueue_exit": proc.returncode, "output": (proc.stdout + proc.stderr)[-1000:],
                          "toast": toast(cls, self.remaining(5))}
            except (OSError, subprocess.TimeoutExpired):
                result = {"enqueue_exit": None, "error": "Local alert invocation unavailable",
                          "toast": toast(cls, self.remaining(5))}
        if result.get("enqueue_exit") == 0:
            if path is not None:
                path.unlink(missing_ok=True)
        else:
            # A rejected card used to be dropped here: the exit code went into the
            # audit trail and nothing read it. Between 2026-09-08 11:07 and
            # 2026-09-09 04:03 that lost 51 escalations to one validator rule, so
            # no stall reached a human at all. Spool it instead; ask-inject
            # surfaces the spool at the start of the next mothership turn.
            append_json(self.root / UNDELIVERED_NAME, {
                "ts": stamp(), "at": self.now(), "cls": cls,
                "session_id": first["session_id"], "slug": first["slug"],
                "enqueue_exit": result.get("enqueue_exit"),
                "output": result.get("output") or result.get("error"),
                "card_file": str(path) if path else None, "card": card})
        previous_session, previous_dispatch = self.session, self.dispatch
        self.session, self.dispatch = first["session_id"], first["dispatch"]
        self.audit("guard:escalate-batch", cls=cls, events=len(queue), card=card, result=result)
        self.session, self.dispatch = previous_session, previous_dispatch
        return {"cards": 1, "events": len(queue), "result": result}

    def mark_lost(self, slug, reason, *, done_exists=False):
        if done_exists:
            # A tab that closed after leaving its DONE marker reached the end of
            # its dispatch. Filing that as "lost" and asking a human what to do
            # about it was the guard's largest source of cards, and the answer
            # was always "nothing" (2026-09-10: the two cards raised for a
            # finished 4-lane research run).
            if self.dispatch:
                ledger.update_record(self.ledger_path, slug=slug, spawn_ts=self.dispatch.spawn_ts,
                    tab_session_id=self.session, status="closed", event="guard:reconcile-done",
                    reason="tab closed after its DONE marker", expect_status=self.dispatch.status)
            self.audit("guard:reconcile-done", reason=reason)
            return {"escalated": False, "completed": True}
        if self.dispatch:
            ledger.update_record(self.ledger_path, slug=slug, spawn_ts=self.dispatch.spawn_ts,
                tab_session_id=self.session, status="lost", event="guard:reconcile", reason=reason,
                expect_status=self.dispatch.status)
        return self.escalate(self.session, "tab_gone", reason)

    def execute(self, session, verdict, obs, dispatch=None):
        self.session, self.dispatch, self.expected_observation = session, dispatch, obs
        action = verdict.action
        if action == "none":
            return {"action": "none"}
        input_actions = {"press_key", "answer_digit", "answer_ask", "deny_permission", "deliver_pending", "nudge", "permission_instruction"}
        if action in input_actions and not self.allowed():
            return {"action": action, "suppressed": "acceptance_canaries_only"}
        self.audit("guard:action", verdict=asdict(verdict))
        if action in input_actions and action != "answer_ask":
            self.send_deadline = time.monotonic() + SEND_TIMEOUT_SECONDS
        try:
            if action == "press_key":
                result = self.press_key(session, verdict.params["key"])
            elif action == "answer_digit":
                result = self.answer_digit(session, verdict.params["digit"])
            elif action == "answer_ask":
                try:
                    result = self.answer_verified_ask(session)
                except ledger.LedgerStateChanged:
                    raise
                except (RuntimeError, OSError, ValueError, KeyError, TypeError, AttributeError,
                        ImportError, IndexError, StopIteration) as exc:
                    self.audit("guard:ask-unverified", reason=type(exc).__name__)
                    result = self.escalate(session, "ask_dialog", "Ask needs human verification")
            elif action == "deny_permission":
                denial = self.answer_digit(session, verdict.params["digit"])
                self.expected_observation = None
                # Only send the instruction after observing the denial's empty input area.
                read = getattr(self.bridge, "_read_screen", self.bridge.read)
                interval = 0.2
                result = {"denial": denial, "instruction": "Input not observed; no text sent",
                          "instruction_pending": True}
                while self.remaining(interval):
                    try:
                        lines = read(session, lines=40)["lines"]
                    except (RuntimeError, OSError):
                        if self.remaining(interval):
                            raise
                        break
                    if not self.remaining(interval):
                        break
                    if input_body(current_input_line(lines)) == "" and "Do you want to proceed?" not in "\n".join(lines[-8:]):
                        result = {"denial": denial, "instruction": self.send_text(session, DENY_TEXT)}
                        break
                    time.sleep(self.remaining(interval))
                    interval = min(1.0, interval * 2)
            elif action == "deliver_pending":
                state, lines = self.validate_screen(session)
                pending = obs.pending_send
                from dispatch_guard import transcript_path
                log_path = transcript_path(dispatch, {"agent_kind": obs.agent_kind})
                def transcript_mtime():
                    return log_path.stat().st_mtime if log_path and log_path.is_file() else None
                before_mtime = transcript_mtime()
                if not pending_matches(input_body(current_input_line(lines)), pending,
                                       state.get("input_revision"), state["view"].get("session_epoch")):
                    raise RuntimeError("Machine draft provenance changed")

                def stop_if_refused(reason):
                    if reason in ("target_changed", "still_pasting"):
                        if reason == "target_changed" and pending.get("expected_conversation") is not None:
                            resolve_pending(self.root, pending, reason)
                        raise RuntimeError(reason)

                def write_pending(before, **payload):
                    response = self.guarded_write(session, expected_state=before,
                                                  expected_conversation=pending.get("expected_conversation"), **payload)
                    if isinstance(response, dict):
                        stop_if_refused(response.get("reason"))
                    module = load_bridge()
                    if "key" in payload:
                        written = isinstance(response, dict) and (
                            response.get("enterWritten") is True or
                            ("enterWritten" not in response and module.accepted_write(response)
                             and (response.get("sent") is True or module.confirmed_key_write(response))))
                    else:
                        receipt = {"sent": True, **response} if module.confirmed_key_write(response) else response
                        written = module.text_write_status(receipt) is True
                    if written:
                        # Save only our own revision before another read can time out or see a human edit.
                        append_json(self.root / "pending_sends.jsonl", dict(pending,
                            input_revision_after=before["input_revision"] + 1,
                            session_epoch=before["view"]["session_epoch"]))
                    if "text" in payload and (not written or not module.accepted_write(response)):
                        raise RuntimeError("Draft write was not acknowledged")
                    return response

                if verdict.params["corrupted"]:
                    write_pending(state, text="\x15")
                    self.expected_observation = None
                    time.sleep(self.remaining(0.2))
                    after_clear = self.bridge.status(session)
                    if (after_clear.get("input_revision") != state["input_revision"] + 1 or
                            after_clear["view"].get("session_epoch") != state["view"].get("session_epoch")):
                        raise RuntimeError("External input after clearing; no re-paste")
                    cleared = self.bridge.read(session, lines=40)["lines"]
                    if input_body(current_input_line(cleared)) != "":
                        raise RuntimeError("Ctrl-U did not clear the known machine draft")
                    if obs.agent_kind == "claude":
                        write_pending(after_clear, text="\x1b[200~" + pending["text"] + "\x1b[201~")
                        time.sleep(self.remaining(0.2))
                        pasted = self.bridge.status(session)
                        pasted_lines = self.bridge.read(session, lines=40)["lines"]
                        if (pasted.get("input_revision") != after_clear["input_revision"] + 1 or
                                pasted["view"].get("session_epoch") != after_clear["view"].get("session_epoch") or
                                not pending_matches(input_body(current_input_line(pasted_lines)),
                                                    dict(pending, input_revision_after=None))):
                            raise RuntimeError("Re-paste did not stabilize as the owned draft")
                        state = pasted
                        result = write_pending(state, key="enter")
                    else:
                        result = self.send_text(session, pending["text"],
                                                expected_conversation=pending.get("expected_conversation"))
                        stop_if_refused(result.get("write_reason"))
                else:
                    result = write_pending(state, key="enter")
                queued = isinstance(result, dict) and result.get("queued") is True
                remaining = self.remaining(SEND_TIMEOUT_SECONDS)
                observed = observe_delivery(self.bridge, session, state, timeout=remaining,
                    transcript_mtime=transcript_mtime, before_mtime=before_mtime,
                    sleep=time.sleep, clock=time.monotonic) if remaining and not queued else {"delivered_confirmed": False}
                if queued or observed["delivered_confirmed"]:
                    resolve_pending(self.root, pending, "queued" if queued else "delivered_confirmed")
                result = {"write": result, **observed}
            elif action == "permission_instruction":
                result = self.send_text(session, DENY_TEXT)
            elif action == "nudge":
                result = self.send_text(session, NUDGE_TEXT)
            elif action == "mark_lost":
                result = self.mark_lost(obs.slug, verdict.reason, done_exists=obs.done_exists)
            else:
                if action == "block" and dispatch and dispatch.status != "blocked":
                    ledger.update_record(self.ledger_path, slug=dispatch.slug,
                        spawn_ts=dispatch.spawn_ts, tab_session_id=session,
                        status="blocked", event="guard:auth-blocked", expect_status=dispatch.status)
                result = self.escalate(session, verdict.params.get("escalation", verdict.cls), verdict.reason)
        except ledger.LedgerStateChanged as exc:
            # The run changed between the read and the write: not done, judged again next cycle (SK-r3-11).
            # dispatch_guard stores no terminal state for this result.
            result = {"action": action, "reconciled": False, "skipped": STATE_CHANGED, "alerts": 0,
                      "detail": str(exc)[:200]}
        except (RuntimeError, OSError, ValueError, KeyError, StopIteration) as exc:
            result = {"observed": False, "error": type(exc).__name__ + ": " + str(exc)[:200]}
        finally:
            self.send_deadline = None
        self.audit("guard:action-result", action=action, result=result)
        return result
