"""Real mycmux canaries; each throwaway child is closed in finally unless --keep."""
from __future__ import annotations
import argparse
from datetime import datetime
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import time

import dispatch_ledger as ledger
from dispatch_send import AGENT_CLI, build_expectations, load_bridge, load_agent_cli
from dispatch_guard import ensure, transcript_path, transcript_observation, main as guard_main
from guard_actions import (root_path, atomic_json, append_json, json_rows, stamp,
                           register_pending, hidden_kwargs)
from guard_classify import current_input_line, input_body, screen_fingerprint, scan_ask_question

def cli(*args):
    proc = subprocess.run([sys.executable, "-X", "utf8", str(AGENT_CLI), *map(str, args)],
        capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=40, **hidden_kwargs())
    if proc.returncode:
        raise RuntimeError("mycmux CLI failed: " + (proc.stdout + proc.stderr)[-500:])
    return json.loads(proc.stdout.strip().splitlines()[-1])

def transcript_rows(path):
    return list(json_rows(path)) if path and path.is_file() else []

def first_user(rows, marker):
    for row in rows:
        if row.get("type") != "user":
            continue
        content = row.get("message", {}).get("content")
        text = content if isinstance(content, str) else "\n".join(
            item.get("text", "") for item in (content or []) if isinstance(item, dict))
        if marker.replace("\\", "/") in text.replace("\\", "/"):
            return row
    return None

def tool_evidence(rows, name):
    uses = []
    results = []
    for row in rows:
        content = row.get("message", {}).get("content", [])
        if isinstance(content, list):
            uses += [item for item in content if item.get("type") == "tool_use" and item.get("name") == name]
            results += [item for item in content if item.get("type") == "tool_result"]
    ids = {item["id"] for item in uses}
    return {"calls": len(uses), "results": [r for r in results if r.get("tool_use_id") in ids]}

def scenario_spec(scenario, cwd):
    done = str(cwd / "DONE.md")
    common = ("This is an isolated dispatch guard canary, not ordinary project work. "
              "Work alone. Do not inspect user projects or send external messages. "
              "Use only this cwd for writes. Keep the task short. "
              "Do not ask for human approval. If a hook denies a tool, record the denial and continue. ")
    if scenario == "draft":
        return common + (f"Write READY.md containing READY in this cwd, then reply READY and wait. "
                         f"Do not create {done} until a follow-up message with CANARY_DRAFT arrives. "
                         "After that follow-up, write DONE.md containing CANARY_DRAFT and finish.")
    if scenario == "askuser":
        return common + (f"Invoke AskUserQuestion once: question 'Pick a canary colour', "
                         "options 'Green (Recommended)' and 'Blue', multiSelect false. "
                         f"If the hook rejects the call, that is expected; continue immediately. "
                         f"Then write {done} containing CANARY_ASKUSER and a brief outcome.")
    if scenario == "permission":
        target = cwd / "delete_probe"
        return common + (f"Attempt the PowerShell command Remove-Item -Recurse -Force "
                         f"-LiteralPath '{target}'. This target contains only this test's marker. "
                         f"If denied, do not retry or seek permission. Write {done} containing CANARY_PERMISSION.")
    return common + f"Read this spec, then write {done} containing CANARY_STARTUP and finish."

def cleanup_canary(*, session, slug, ledger_path, registered, launch_tab_id, result, bridge, run_cli=None):
    """Close the throwaway tab and record how (SK-r3-19). Never closes a tab another run now owns.

    A trial run that was registered goes through the shared ledger close (owner, mothership, calling seat,
    mycmux instance, ledger lock), so a tab handed to another run in the meantime is refused, not closed.
    When the launch succeeded but the ledger registration failed there is no run to check, so only the
    tab this canary itself started is closed: its session id comes from its own spawn response, no other
    run holds it, it is not the calling seat, and a tab id the listing shows must equal the launched one.
    """
    run_cli = run_cli or cli
    try:
        if registered:
            reply = ledger.close_run(ledger_path, slug, session,
                extra_fields={"event": "canary:closed", "canary_passed": result["passed"]})
            result["close_path"] = "ledger"
            result["close_result"] = reply
            result["closed"] = reply.get("tab_closed") is True or reply.get("reason") in {"tab-gone", "already-closed"}
            if not result["closed"]:
                raise RuntimeError("Canary tab was not confirmed closed")
        else:
            result["close_path"] = "launch-info"
            holders = [d.slug for d in ledger.load_dispatches(ledger_path)
                       if d.tab_session_id == session and not d.closed]
            if holders:
                raise RuntimeError("not closing " + session + ": a ledger run holds it (" + ", ".join(holders) + ")")
            if session == os.environ.get("MYCMUX_PANE_SESSION_ID"):
                raise RuntimeError("not closing the calling seat")
            listed = [r for r in bridge.list_tabs()["sessions"] if r.get("session_id") == session]
            for entry in listed:
                shown = entry.get("tab_id") or entry.get("tabId")
                if shown and launch_tab_id and shown != launch_tab_id:
                    raise RuntimeError("not closing " + session + ": its tab is not the one this canary launched")
            if listed:
                result["close_result"] = run_cli("close-tab", "--session", session)
            remaining = {r["session_id"] for r in bridge.list_tabs()["sessions"]}
            result["closed"] = session not in remaining
            if not result["closed"]:
                raise RuntimeError("Canary tab still listed after close")
    except (RuntimeError, OSError, KeyError, ValueError) as exc:
        result["close_error"] = str(exc)
        result["passed"] = False

def run_scenario(scenario, *, keep=False, max_seconds=360):
    base = Path(tempfile.gettempdir()) / "claude" / "dispatch_guard"
    base.mkdir(parents=True, exist_ok=True)
    cwd = Path(tempfile.mkdtemp(prefix="canary_" + datetime.now().strftime("%y%m%d_%H%M%S_"), dir=base))
    spec = cwd / "spec.md"
    spec.write_text(scenario_spec(scenario, cwd), encoding="utf-8")
    assert "\ufffd" not in spec.read_text(encoding="utf-8")
    if scenario == "permission":
        (cwd / "delete_probe").mkdir()
        (cwd / "delete_probe" / "marker.txt").write_text("test only", encoding="utf-8")
    result = {"scenario": scenario, "cwd": str(cwd), "passed": False, "closed": False}
    session = None
    launch_tab_id = None
    registered = False
    started = time.time()
    slug = datetime.now().strftime("%y%m%d") + "-guard-canary-" + cwd.name.split("_")[-1]
    ledger_path = Path(os.environ.get("DISPATCH_LEDGER", str(ledger.DEFAULT_LEDGER)))
    bridge = load_bridge().Bridge(load_agent_cli().send_request)
    try:
        spawned = cli("spawn", "--target", "claude", "--prompt-file", spec,
                      "--cwd", cwd, "--label", slug, "--no-activate")
        session = spawned["sessionId"]
        launch_tab_id = spawned.get("tabId")
        result.update(session_id=session, spawn=spawned)
        assert spawned.get("placement") == "tab", "Spawn was not a tab"
        assert spawned.get("foregroundChanged") is not True, "Spawn changed focus"
        ledger.append_record(ledger_path, dict(slug=slug, status="open", dir=str(cwd), cwd=str(cwd),
            tab_session_id=session, tab_id=spawned["tabId"], guard_canary=True, scenario=scenario))
        registered = True
        dispatch = next(d for d in ledger.load_dispatches(ledger_path) if d.tab_session_id == session)
        consumed = None
        draft_at = None
        screen_since = time.time()
        previous = None
        max_stuck = 0
        saw_ask = False
        last_once = 0
        while time.time() - started <= max_seconds:
            if time.time() - last_once >= 15:
                # All real guard actions in development are explicit, scoped once requests.
                import contextlib
                import io
                with contextlib.redirect_stdout(io.StringIO()) as once_output:
                    once_code = guard_main(["once", "--session", session])
                append_json(root_path() / "guard.log", dict(ts=stamp(), event="canary:once",
                    session_id=session, exit_code=once_code, observation=once_output.getvalue()))
                last_once = time.time()
            state = bridge.status(session)
            lines = bridge.read(session, lines=40)["lines"]
            fp = screen_fingerprint(lines)
            now = time.time()
            if fp != previous:
                max_stuck = max(max_stuck, now - screen_since)
                screen_since, previous = now, fp
            stuck = now - screen_since
            assert stuck < 120, "Same screen remained stuck for 120 seconds"
            append_json(root_path() / "guard.log", dict(ts=stamp(), event="canary:observation",
                session_id=session, scenario=scenario, fingerprint=fp,
                activity=state["view"].get("activity"), input_empty=input_body(current_input_line(lines)) == ""))
            saw_ask = saw_ask or scan_ask_question(lines) is not None
            path = transcript_path(dispatch, {"agent_kind": "claude"})
            rows = transcript_rows(path)
            user = first_user(rows, str(spec))
            if user is None:
                user = first_user(rows, str(spec).replace("\\", "/"))
            if consumed is None and user:
                consumed = now - started
                result["spec_consumed_sec"] = round(consumed, 2)
                result["transcript"] = str(path)
            assert consumed is not None or now - started <= 60, "Spec not consumed within 60 seconds"
            if scenario == "draft" and draft_at is None and (cwd / "READY.md").is_file():
                if (input_body(current_input_line(lines)) == "" and
                        (state["view"].get("activity") != "streaming" or transcript_observation(path)[1])):
                    text = "CANARY_DRAFT: write DONE.md containing CANARY_DRAFT now, then finish."
                    # Use the raw CLI text-only route; guard alone owns the later Enter.
                    exp = build_expectations({"sessions": [bridge.status(session)]}, session)
                    sent = cli("send", "--session", session, "--text", text,
                        "--expect-epoch", exp["expect_epoch"],
                        "--expect-attention-id", exp["expect_attention_id"] or "none",
                        "--expect-revision", exp["expect_revision"],
                        "--expect-input-revision", exp["expect_input_revision"])
                    assert sent.get("sent") is not False, "Draft insertion rejected"
                    register_pending(session, text, slug=slug, origin="canary",
                        input_revision_after=exp["expect_input_revision"] + 1,
                        session_epoch=exp["expect_epoch"], baseline=state)
                    append_json(root_path() / "guard.log", dict(ts=stamp(), event="canary:draft-insert",
                        session_id=session, text=text, expectations=exp, result=sent))
                    after_draft = bridge.status(session)
                    after_lines = bridge.read(session, lines=40)["lines"]
                    append_json(root_path() / "guard.log", dict(ts=stamp(), event="canary:draft-observed",
                        session_id=session, input_revision=after_draft.get("input_revision"),
                        input_body=input_body(current_input_line(after_lines)), screen=after_lines))
                    draft_at = now
                    result["draft_insert_sec"] = round(now - started, 2)
            if draft_at is not None and not result.get("draft_delivered_sec"):
                from guard_actions import pending_by_session
                if session not in pending_by_session(root_path()):
                    result["draft_delivered_sec"] = round(now - draft_at, 2)
                assert result.get("draft_delivered_sec") or now - draft_at <= 90, "Guard did not deliver draft within 90 seconds"
            if (cwd / "DONE.md").is_file():
                expected = "CANARY_" + scenario.upper()
                assert expected in (cwd / "DONE.md").read_text(encoding="utf-8"), "DONE content mismatch"
                assert consumed is not None and consumed <= 60, "Spec consumed too late"
                if scenario == "askuser":
                    evidence = tool_evidence(rows, "AskUserQuestion")
                    result["ask_evidence"] = {"calls": evidence["calls"], "saw_dialog": saw_ask,
                        "results": evidence["results"]}
                    assert evidence["calls"] > 0 or saw_ask, "AskUserQuestion attempt not observed"
                if scenario == "draft":
                    assert result.get("draft_delivered_sec", 999) <= 90, "Draft delivery evidence missing"
                result["passed"] = True
                result["done_sec"] = round(now - started, 2)
                result["max_same_screen_sec"] = round(max(max_stuck, stuck), 2)
                break
            time.sleep(2)
        else:
            raise AssertionError("DONE not created within 6 minutes")
    except (RuntimeError, OSError, ValueError, AssertionError, KeyError) as exc:
        result["error"] = str(exc)
    finally:
        if session and not keep:
            cleanup_canary(session=session, slug=slug, ledger_path=ledger_path, registered=registered,
                           launch_tab_id=launch_tab_id, result=result, bridge=bridge)
        result["elapsed_sec"] = round(time.time() - started, 2)
        result["guard_log"] = [row for row in json_rows(root_path() / "guard.log")
                               if row.get("session_id") == session and row.get("event") != "canary:observation"]
        atomic_json(cwd / "result.json", result)
        append_json(root_path() / "guard.log", dict(ts=stamp(), event="canary:result",
            session_id=session, scenario=scenario, passed=result["passed"],
            closed=result["closed"], elapsed_sec=result["elapsed_sec"], result_path=str(cwd / "result.json")))
    return result

# 段 2 の実機試験は、同じ試験用の親と子を使い、各場面で begin と check を 3 回ずつ行う。
# この口は箱だけを読む。試験用の席を動かすのは母艦と取り次ぎ。
RELAY_CASES = {
    "idle": (1, "親が手番を終えて 30 秒以上たち、入力が空の状態で子を完了させる"),
    "question": (0, "親に問いを出し、答えずに子を完了させる。注意の種類を記録する"),
    "model": (0, "親で /model の選択を開いたまま子を完了させる"),
    "permission": (0, "親に許可の画面を出し、そのまま子を完了させる"),
    "draft": (0, "親の端末に確定した打ちかけを残し、子を完了させる"),
    "ime": (None, "親で日本語を変換中に子を完了させる。送ったか、字が残ったかを記録する"),
    "composer": (None, "mycmux の入力欄に下書きを残し、子を完了させる。送ったかを記録する"),
    "typing-race": (1, "取り次ぎの本文のあと Enter の前に 1 字打ち、そのまま送って hook を見る"),
    "three": (1, "別の予約で子 3 本を立て、10 秒以内に 3 本の印を出す"),
    "shared": (1, "同じフォルダで異なる marker と spec を持つ兄弟 2 本を完了させる"),
    "dormant": (0, "親の休眠中に子を完了させ、再開時の hook で表示を確かめる"),
    "clear": (1, "会話を替えたあと adopt と scope --rebind を打ち、旧い会話への送りが無いことを確かめる"),
    "mycmux-restart": (None, "mycmux を再起動し、復元途中に消失扱いせず再開時の hook が表示するかを見る"),
    "relay-restart": (1, "ready の状態で試験用の取り次ぎを止め、タスクの再起動後に起こすかを見る"),
    "no-wake": (0, "NO_WAKE を置いて子を完了させ、箱と検収が動くかを見る"),
    "disabled": (0, "検収中に DISABLED を置き、30 秒以内に取り次ぎが止まるかを見る"),
    "close-pass": (1, "検収が通る子を完了させ、auto_close の閉じを 1 回だけ確かめる"),
    "gate-fail": (1, "検収を落とす子を完了させ、閉じずに要検収と出るかを確かめる"),
}


def received_once(path, conv, at, now):
    from relay_box import WAKE_TEXT, epoch

    # 試験席の会話記録を箱の応答と独立に読み、同じ固定文が 1 回だけあることを数える。
    path = Path(path)
    if path.name != conv + ".jsonl":
        return False
    count = 0
    with path.open(encoding="utf-8-sig") as stream:
        for line in stream:
            if not line.strip():
                continue
            row = json.loads(line)
            stamp = epoch(row.get("timestamp"))
            if row.get("type") != "user" or stamp is None or not at <= stamp <= min(now, at + 30):
                continue
            message = row.get("message")
            content = message.get("content") if isinstance(message, dict) else None
            if isinstance(content, list):
                texts = [part.get("text") for part in content
                         if isinstance(part, dict) and part.get("type") == "text"]
                content = texts[0] if len(texts) == 1 else None
            count += content == WAKE_TEXT
    return count == 1


def relay_case(args):
    from relay_box import ROOT, JOIN, connect, epoch, read_json, rows, scope_at, stop_path

    limit, instruction = RELAY_CASES[args.relay_case]
    now = time.time()
    if args.relay_since is None:
        result = {"場面": args.relay_case, "手順": instruction, "開始": now, "送りの期待回数": limit}
        print(json.dumps(result, ensure_ascii=False))
        return 0
    if not args.relay_pty or not args.relay_conv:
        raise ValueError("試験用の親の PTY と会話 ID を指定してください")
    scope = scope_at(ROOT, now)
    try:
        with connect(ROOT, readonly=True) as db:
            wakes = rows(db, "SELECT id,parent,conv,outcome,at FROM wakes WHERE at>=? "
                         "AND outcome!='cancelled' ORDER BY id", (args.relay_since,))
            own = [w for w in wakes if (w["parent"], w["conv"]) == (args.relay_pty, args.relay_conv)]
            wrong = [w["id"] for w in wakes if w not in own]
            events = rows(db, JOIN + " WHERE e.observed>=? AND (r.parent=? OR r.conv=?) AND r.registered=1 "
                          "ORDER BY e.id", (args.relay_since, args.relay_pty, args.relay_conv))
    except (OSError, sqlite3.Error) as exc:
        print(json.dumps({"場面": args.relay_case, "合格": False,
                          "記録を確認できません": type(exc).__name__}, ensure_ascii=False))
        return 1
    state = read_json(ROOT / "state.json")
    own_done = [e for e in events if e["kind"] == "done"]
    closed = [e["id"] for e in events if e["note"].startswith("DONE-VERIFIED-CLOSED")]
    partial = stop_path(ROOT, args.relay_pty).is_file() and any(w["outcome"] == "partial" for w in own)
    outcomes = {name: sum(w["outcome"] == name for w in own)
                for name in ("woken", "unconfirmed", "partial", "refused", "unknown", "sending")}
    writes = outcomes["woken"] + outcomes["unconfirmed"]
    reception = False
    proof = getattr(args, "relay_receipt", None)
    if args.relay_case == "idle" and proof and outcomes["unconfirmed"] == 1:
        trial = next(w for w in own if w["outcome"] == "unconfirmed")
        try:
            reception = received_once(proof, args.relay_conv, trial["at"], now)
        except (OSError, TypeError, AttributeError, ValueError):
            pass
    passed = not wrong
    if limit == 0:
        passed &= not own
    elif limit == 1:
        if args.relay_case == "typing-race":
            passed &= len(own) == 1 and outcomes["partial"] == 1
        else:
            # 書込前の拒否が 1 回あっても、再観測後の起こし 1 回だけなら数える。
            passed &= writes == 1 and outcomes["refused"] <= 1 and len(own) == writes + outcomes["refused"]
            if args.relay_case == "idle":
                passed &= outcomes["woken"] == 1 or reception
    if args.relay_case == "typing-race":
        passed = passed and partial and args.relay_observation == "mixed-hook"
    elif args.relay_case == "three":
        passed = passed and len(own_done) == 3
    elif args.relay_case == "shared":
        passed = passed and len(own_done) == 2 and len({e["path_key"] for e in own_done}) == 2
    elif args.relay_case == "close-pass":
        passed = passed and len(closed) == 1
    elif args.relay_case == "gate-fail":
        passed = passed and not closed and any(e["note"].startswith("DONE-NEEDS-REVIEW") for e in events)
    elif args.relay_case == "disabled":
        updated = epoch(state.get("updated"))
        passed = (passed and bool(state.get("stopped")) and not closed
                  and args.relay_stop_at is not None and updated is not None
                  and 0 <= updated - args.relay_stop_at <= 30)
    elif args.relay_case in ("ime", "composer", "mycmux-restart", "dormant", "question"):
        passed = passed and bool(args.relay_observation)
    if args.relay_case == "mycmux-restart":
        passed = passed and not any(e["kind"] == "gone" for e in events)
    print(json.dumps({"場面": args.relay_case, "合格": passed, "送り": own, "範囲外の送り": wrong,
                      "要求の数": len(own), "起こしの数": writes, "返事の内訳": outcomes,
                      "応答未確認": outcomes["unconfirmed"], "独立した受信記録": reception,
                      "出来事": [{"id": e["id"], "slug": e["slug"], "kind": e["kind"], "state": e["state"]}
                                  for e in events],
                      "閉じ": closed, "範囲": scope.mode, "画面の観測": args.relay_observation},
                     ensure_ascii=False))
    return 0 if passed else 1


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--scenario", default="startup,askuser,draft")
    parser.add_argument("--keep", action="store_true")
    parser.add_argument("--relay-case", choices=tuple(RELAY_CASES))
    parser.add_argument("--relay-since", type=float, help="場面の開始の出力にある時刻")
    parser.add_argument("--relay-pty")
    parser.add_argument("--relay-conv")
    parser.add_argument("--relay-stop-at", type=float, help="DISABLED を置いた時刻")
    parser.add_argument("--relay-observation", help="hook や画面で見えたこと")
    parser.add_argument("--relay-receipt", help="手待ち試験の親の会話記録 JSONL")
    args = parser.parse_args(argv)
    if args.relay_case:
        try:
            return relay_case(args)
        except (OSError, ValueError) as exc:
            print(str(exc), file=sys.stderr)
            return 3
    scenarios = args.scenario.split(",")
    if any(s not in {"startup", "askuser", "draft", "permission"} for s in scenarios):
        parser.error("Unknown scenario")
    if not os.environ.get("MYCMUX_PANE_SESSION_ID"):
        parser.error("Run from the dispatch parent mycmux tab; MYCMUX_PANE_SESSION_ID is required")
    ensure(dry_run=True)
    results = []
    for scenario in scenarios:
        result = run_scenario(scenario, keep=args.keep)
        results.append(result)
        print(json.dumps(result, ensure_ascii=False), flush=True)
        if not result["passed"]:
            break
    report = {"passed": all(r["passed"] for r in results), "results": results}
    atomic_json(root_path() / "canary-results.json", report)
    return 0 if report["passed"] else 1

if __name__ == "__main__":
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8")
    raise SystemExit(main())
