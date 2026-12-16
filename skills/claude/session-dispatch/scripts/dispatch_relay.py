"""子の完了を受領箱へ取り次ぐ。"""
from __future__ import annotations

import argparse
from collections import Counter, defaultdict
from contextlib import nullcontext
from datetime import datetime
from stat import S_ISREG
import glob
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import sys
import threading
import time
import traceback
import uuid
from dataclasses import dataclass

import dispatch_ledger as ledger
import dispatch_watch as watch
import relay_box as box
import relay_wake as wake

INTERVAL = 15
OUTAGE = 60
DAY = 86400
GATE_LIMIT = 600
MIN_GATE = 1.5 * wake.GIB
SCRIPT = Path(__file__).resolve()
LEDGER = box.CLAUDE / "dispatch" / "ledger.jsonl"
ACTIVE = ledger.ACTIVE_STATUSES | ledger.DONE_STATUSES
KEY = " WHERE slug=? AND spawn=?"
CALL_ERRORS = wake.CALL_ERRORS
NO_WINDOW = wake.NO_WINDOW


def stall_stacks(limit=40, max_threads=8):
    # Diagnostic only: where every other thread is when the 3-minute watchdog fires.
    # Innermost frame first; file name, line and function only (no source text, no locals).
    # 40 frames: a recursive glob adds one frame per folder level, so 12 can hide the relay's own step.
    me = threading.get_ident()
    main = threading.main_thread().ident
    try:
        out = {}
        # main thread first so the thread cap can never drop it
        for ident, frame in sorted(sys._current_frames().items(), key=lambda kv: kv[0] != main):
            if ident == me:
                continue
            if len(out) >= max_threads:
                out["more_threads"] = True
                break
            summary = traceback.StackSummary.extract(traceback.walk_stack(frame), limit=limit, lookup_lines=False)
            key = ("main:" if ident == main else "") + str(ident)
            out[key] = [f"{Path(f.filename).name}:{f.lineno} {f.name}" for f in summary]
        return out
    except Exception as exc:  # never let the diagnostic block the exit
        return {"error": type(exc).__name__}


class StopGate(Exception):
    pass


class ChangedMark(StopGate):
    pass


@dataclass
class Runtime:
    root: Path = box.ROOT
    ledger_path: Path = LEDGER
    projects: Path = box.CLAUDE / "projects"
    bridge: object = None
    now: object = time.time
    memory: object = wake.memory_available
    checkpoint: object = lambda _: None
    launch: object = None
    gate_runner: object = None
    asks: object = None

    def action_lock(self):
        name = hashlib.sha256(str(self.root.absolute()).casefold().encode()).hexdigest()[:20]
        return wake.mutex("ClaudeOpsDispatchRelayAction-" + name, 2000)

    def verifier_lock(self, run, wait=0):
        name = hashlib.sha256(box.dumps([box.path_key(self.root), *box.run_key(run)]).encode()).hexdigest()[:24]
        return wake.mutex("ClaudeOpsDispatchRelayVerify-" + name, wait)

    def need_bridge(self, pulse=lambda: None, *, timeout=10):
        if self.bridge is None:
            if box.path_key(box.CLAUDE) != box.path_key(Path.home() / ".claude"):
                raise RuntimeError("写しでは mycmux を差し替えてください")
            self.bridge = wake.live_bridge(pulse, timeout=timeout)
        return self.bridge

    def start_worker(self, item, token):
        if self.launch is not None:
            return self.launch(item, token)
        self.need_bridge()
        argv = [str(Path(sys.executable).with_name("pythonw.exe")), "-X", "utf8", str(SCRIPT),
                "verify", "--slug", item["slug"], "--spawn-ts", item["spawn"], "--job", token]
        return subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                stderr=subprocess.DEVNULL, creationflags=NO_WINDOW, close_fds=True)


def stamp(now):
    return datetime.fromtimestamp(now).astimezone().isoformat(timespec="seconds")


def clear_inherited():
    for key in list(os.environ):
        if key.upper().startswith(("MYCMUX_", "CLAUDE", "DISPATCH_")):
            os.environ.pop(key)


def current(runtime, run):
    matches = ledger.find_dispatches(ledger.load_dispatches(runtime.ledger_path), *box.run_key(run))
    return next((d for d in matches if d.tab_session_id == run["tab"]), None)


def record_fields(d, now):
    return dict(slug=d.slug, spawn=d.spawn_ts, dir=str(d.get("dir") or ""), cwd=d.get("cwd"),
                tab=d.tab_session_id, status=d.status,
                activity=box.epoch(d.get("ts")) or box.epoch(d.spawn_ts) or now)


def distinct_run(record):
    # 台帳の時刻は保ったまま、同じ鍵を持つ別 PTY に箱の行を割り当てる。
    suffix = hashlib.sha256(box.dumps([record["tab"]]).encode()).hexdigest()[:24]
    return record | {"source_spawn": record["spawn"], "spawn": record["spawn"] + "#" + suffix}


def add_run(db, record, **values):
    columns = record | values
    changes = ", ".join(f"{k}=excluded.{k}" for k in columns if k not in ("slug", "spawn"))
    db.execute(
        f"INSERT INTO runs ({', '.join(columns)}) VALUES ({', '.join('?' for _ in columns)}) "
        f"ON CONFLICT (slug, spawn) DO UPDATE SET {changes}", tuple(columns.values()),
    )
    return box.one(db, "SELECT * FROM runs" + KEY, (record["slug"], record["spawn"]))


def reserve(db, directory, slug, spec, now, occupied=(), *, replace_existing=False):
    ledger.validate_slug(slug)
    if not directory.is_absolute() or not spec.is_absolute():
        raise ValueError("便のフォルダと spec は絶対パスで指定してください")
    with (nullcontext() if db.in_transaction else box.transaction(db)):
        key = box.path_key(directory)
        old = box.one(db, "SELECT name FROM markers WHERE dir_key=? AND slug=?", (key, slug))
        if old and not replace_existing:
            name = old["name"]
        else:
            names = {r["name_key"] for r in box.rows(db, "SELECT name_key FROM markers WHERE dir_key=?", (key,))}
            names |= {box.path_key(p) for p in occupied}
            if directory.is_dir():
                names |= {box.path_key(p) for p in directory.iterdir()}
            index = 1
            while True:
                suffix = "" if index == 1 else f"_{index}"
                name = f"完了_{slug}{suffix}.md"
                if box.path_key(directory / name) not in names:
                    break
                index += 1
        spec_key = box.path_key(spec)
        box.publish_reservation_index(db, spec_key)
        db.execute("INSERT INTO markers (dir_key,slug,name,name_key,spec_key,spec,expires) VALUES (?,?,?,?,?,?,?) "
                   "ON CONFLICT(dir_key,slug) DO UPDATE SET name=excluded.name, name_key=excluded.name_key, "
                   "spec_key=excluded.spec_key,spec=excluded.spec,expires=excluded.expires, "
                   "spec_digest=CASE WHEN markers.spec_key=excluded.spec_key AND markers.name=excluded.name "
                   "AND markers.expires>? THEN markers.spec_digest END, "
                   "bound_at=CASE WHEN markers.spec_key=excluded.spec_key AND markers.name=excluded.name "
                   "AND markers.expires>? THEN markers.bound_at END",
                   (key, slug, name, box.path_key(directory / name), spec_key, str(spec), now + DAY, now, now))
        return name


def named_paths(d):
    try:
        return ledger.named_done_markers(d)
    except (OSError, ValueError):
        return []


def exclusive_run(dispatches, slug, tab):
    matches = [d for d in ledger.find_dispatches(dispatches, slug)
               if d.tab_session_id == tab and d.status in ACTIVE]
    if len(matches) != 1:
        raise ValueError("台帳で slug と子の PTY が合う開いた便を 1 本に決められません")
    return matches[0]


def calling_parent(runtime, env):
    pty, conv = env.get("MYCMUX_PANE_SESSION_ID"), env.get("CLAUDE_CODE_SESSION_ID")
    if not box.key_part(pty):
        return None, None
    if box.key_part(conv) and box.seat_conv(runtime.root, pty) == conv:
        try:
            tab = wake.tab_row(runtime.need_bridge().list_tabs()["sessions"], pty)
            if wake.live_terminal(tab, conv):
                return pty, conv
        except CALL_ERRORS:
            pass
    return pty, None


def watch_paths(directory, patterns):
    paths = {}
    for pattern in patterns:
        target = Path(pattern)
        if not target.is_absolute():
            target = directory / target
        for found in glob.iglob(str(target), recursive=True):
            path = Path(found)
            if path.is_file():
                paths[box.path_key(path)] = path
    return paths.values()


def take_baseline(paths, spawned):
    result = {}
    for path in paths:
        try:
            before = path.stat()
            if before.st_mtime < spawned and S_ISREG(before.st_mode):
                digest = box.file_digest(path)
                after = path.stat()
                if signature(before) != signature(after):
                    raise OSError("登録前の印を読んでいる間に変更されました")
                result[box.path_key(path)] = digest
        except FileNotFoundError:
            continue
    return result


def ps_command(*arguments):
    return "& " + " ".join("'" + str(arg).replace("'", "''") + "'" for arg in arguments)


def waiting_line(runtime, run, patterns=()):
    directory = Path(run["dir"])
    watches = list(patterns)
    if run.get("marker"):
        watches.insert(0, str(directory / run["marker"]))
    if watches:
        suffix = hashlib.sha256(box.dumps([*box.run_key(run), run.get("tab")]).encode()).hexdigest()[:20]
        args = []
        for target in watches:
            path = Path(target)
            args.extend(("--watch", str(path if path.is_absolute() else directory / path)))
        return ps_command(sys.executable, "-X", "utf8", SCRIPT.with_name("seat_watch.py"), "wait",
                          "--seat", directory, *args, "--state", runtime.root / f"handback-{suffix}.json")
    return ps_command(sys.executable, "-X", "utf8", SCRIPT.with_name("dispatch_watch.py"),
                      "--slug", run["slug"], "--spawn-ts", run.get("source_spawn") or run["spawn"])


def relay_fields(run):
    return {
        "relay_watch": True, "parent_session_id": run["parent"],
        "parent_claude_session_id": run["conv"], "done_file": run["marker"],
        "relay_done_files": [run["marker"]], "relay_spec": run["spec"], "relay_spec_digest": run["spec_digest"],
        "relay_watch_globs": json.loads(run["globs"]), "relay_wake": run["wake"],
        "relay_baseline": json.loads(run["baseline"]),
        "relay_returned": json.loads(run["returned"]) if run["returned"] else None,
    }


def update_run(runtime, d, **fields):
    return ledger.update_record(runtime.ledger_path, slug=d.slug, spawn_ts=d.spawn_ts,
                                tab_session_id=d.tab_session_id, expect_status=d.status,
                                ledger_ts=stamp(runtime.now()), **fields)


def register(runtime, db, args, env):
    now = runtime.now()
    dispatches = ledger.load_dispatches(runtime.ledger_path)
    d = exclusive_run(dispatches, args.slug, args.tab_session_id)
    record = record_fields(d, now)
    directory, spec = Path(record["dir"]), Path(args.spec)
    if not directory.is_absolute() or not spec.is_absolute():
        raise ValueError("台帳のフォルダと spec は絶対パスが必要です")
    spawned = box.epoch(record["spawn"])
    if spawned is None:
        raise ValueError("台帳の spawn_ts を読めません")
    parent, conv = calling_parent(runtime, env)
    if d.get("parent_session_id") and d.get("parent_session_id") != parent:
        parent, conv = d.get("parent_session_id"), None

    with box.transaction(db):
        existing = box.one(db, "SELECT * FROM runs" + KEY, box.run_key(record))
        others = ledger.find_dispatches(dispatches, d.slug, d.spawn_ts)
        if ((existing and existing["tab"] not in (None, record["tab"]))
                or (not existing and any(other.tab_session_id != d.tab_session_id for other in others))):
            separate = distinct_run(record)
            run = add_run(db, separate, parent=parent, conv=conv, registered=1, retired=1, marker=None)
            directory_key = box.path_key(directory)
            reservation = box.one(db, "SELECT name, spec_key FROM markers WHERE dir_key=? AND slug=?",
                                  (directory_key, d.slug))
            shared = any(other.tab_session_id != d.tab_session_id and other.get("dir")
                         and box.path_key(other.get("dir")) == directory_key for other in others)
            reserved_for_this = not shared and reservation and reservation["spec_key"] == box.path_key(spec)
            name = reservation["name"] if reserved_for_this else f"完了_{d.slug}_{separate['spawn'].split('#')[-1]}.md"
            instruction = "" if reserved_for_this else f"この便の子へ印の名前 {name} を伝えてください。"
            line = waiting_line(runtime, run | {"marker": name})
            box.info(db, run, "rejected", now, "同じ slug と spawn_ts に別の子の PTY があるため要検収。"
                     + instruction + "従来の待ちに戻す 1 行 " + line, root=runtime.root)
            box.record_log(runtime.root, "便の鍵が衝突", slug=d.slug, spawn=d.spawn_ts, tab=d.tab_session_id)
            print("登録を断りました。同じ slug と spawn_ts に別の子の PTY があります")
            if instruction:
                print(instruction)
            print(line)
            if shared:
                print("共用フォルダでは兄弟の DONE.md の節でも起きます")
            return 4
        marker = box.one(db, "SELECT * FROM markers WHERE dir_key=? AND slug=?",
                         (box.path_key(directory), d.slug))
        candidate = directory / args.done_file
        name_ok = (Path(args.done_file).name == args.done_file and marker
                   and marker["name_key"] == box.path_key(candidate))
        spec_agrees = not d.get("spec") or box.path_key(d.get("spec")) == box.path_key(spec)
        other_runs = [r for r in box.rows(db, "SELECT * FROM runs WHERE marker IS NOT NULL AND retired=0")
                      if box.run_key(r) != box.run_key(record) and r["status"] in ACTIVE]
        conflict = any(box.path_key(Path(r["dir"]) / r["marker"]) == box.path_key(candidate)
                       for r in other_runs)
        spec_key = box.path_key(spec)
        spec_conflict = any(r["spec"] and box.path_key(r["spec"]) == spec_key for r in other_runs)
        same_seat = bool(record["tab"] == parent)
        registered = bool(existing and existing["marker"])
        if (registered and existing["spec"] and not same_seat
                and box.path_key(directory / existing["marker"]) == box.path_key(candidate)
                and box.path_key(existing["spec"]) == spec_key
                and existing["spec_digest"] and spec.is_file()
                and box.file_digest(spec) == existing["spec_digest"]):
            print("すでに登録済みです")
            if existing["returned"]:
                print(waiting_line(runtime, existing, json.loads(existing["globs"])))
                return 5
            return 0
        spec_bytes = b""
        spec_text = ""
        if name_ok and marker["spec_key"] == spec_key:
            try:
                spec_bytes = Path(marker["spec"]).read_bytes()
                spec_text = spec_bytes.decode("utf-8-sig")
            except (OSError, UnicodeError):
                pass
        spec_digest = hashlib.sha256(spec_bytes).hexdigest()
        bound_at = box.epoch(marker["bound_at"]) if marker else None
        binding_ok = (name_ok and marker["spec_digest"] == spec_digest and bound_at is not None
                      and int(bound_at) <= int(spawned) and box.marker_in_text(marker["name"], spec_text))
        if (not marker or marker["expires"] <= now or not binding_ok or conflict or spec_conflict or same_seat
                or registered or marker["spec_key"] != spec_key or not spec_agrees):
            repair_spec = Path(d.get("spec")) if d.get("spec") and Path(d.get("spec")).is_absolute() else spec
            if spec_conflict or same_seat or registered:
                name = marker["name"] if marker else candidate.name
            else:
                name = reserve(db, directory, d.slug, repair_spec, now,
                               (p for row in dispatches if row.status in ACTIVE for p in named_paths(row)),
                               replace_existing=conflict)
            run = existing if existing and existing["marker"] else add_run(
                db, record, parent=parent, conv=conv, registered=1, retired=1
            )
            box.info(db, run, "rejected", now, "登録を断った便 (要検収)。予約名と spawn 前の spec を照らしてください",
                     root=runtime.root)
            if same_seat:
                print("登録を断りました。親と子に同じ PTY は指定できません")
            elif spec_conflict or registered:
                print("登録を断りました。別便と同じ spec、または登録済みの spec の変更を確認してください")
            else:
                print("登録を断りました。予約名と spawn 前の preflight の本文を確かめてください")
                print(ps_command(sys.executable, "-X", "utf8", SCRIPT.with_name("dispatch_send.py"),
                                 "--slug", d.slug, "--spawn-ts", d.spawn_ts, "--text", f"完了の印は {name} に書いてください"))
            print(waiting_line(runtime, run | {"marker": name}, args.watch))
            print("共用フォルダでは兄弟の DONE.md の節でも起きます")
            return 4

        name = marker["name"]
        exact = directory / name
        if box.path_key(exact) != box.path_key(exact.parent) + "/" + name.casefold():
            raise ValueError("予約した印は便のフォルダの実ファイルにしてください")
        baseline = take_baseline([exact, *watch_paths(directory, args.watch)], spawned)
        # 検収の予約とその解析を同じバイト列に結び付ける。
        gate = watch.parse_gate_text(spec_text)
        stopped = (runtime.root / "DISABLED").exists() or box.stale(runtime.root, now)
        reason = {"at": now, "reason": "取り次ぎが止まっています"} if stopped else None
        run = add_run(db, record, parent=parent, conv=conv, registered=1, marker=name, spec=marker["spec"],
                      spec_digest=spec_digest, globs=box.dumps(args.watch), baseline=box.dumps(baseline),
                      wake=args.wake or ("verdict" if gate else "arrival"),
                      returned=box.dumps(reason) if reason else None, retired=0)
        update_run(runtime, d, **relay_fields(run))
        for path in baseline:
            box.info(db, run, "baseline", now, "登録前からあった印", root=runtime.root, path=path)
    if stopped:
        print("取り次ぎが止まっています")
        print(waiting_line(runtime, run, args.watch))
        print("共用フォルダでは兄弟の DONE.md の節でも起きます")
        return 5
    print("登録しました" if conv else "登録しました。親の会話を確かめられないため箱だけに残します")
    return 0


def scope_command(runtime, args, env):
    now = runtime.now()
    path = runtime.root / "scope.json"
    if not args.set and not args.rebind:
        print(box.dumps(vars(box.scope_at(runtime.root, now))))
        return 0
    with runtime.action_lock() as locked:
        if not locked:
            raise ValueError("取り次ぎの操作中です")
        if args.rebind:
            current_scope = box.scope_at(runtime.root, now)
            pty, conv = calling_parent(runtime, env)
            row = current_scope.row(pty)
            if not row or not conv:
                raise ValueError("有効な同じ PTY の範囲と、新しい会話が必要です")
            raw = box.read_json(path)
            for entry in raw["parents"]:
                if isinstance(entry, dict) and entry.get("pty") == pty and entry.get("conv") == row["conv"]:
                    entry["conv"] = conv
        elif args.set == "parents":
            expiration = box.epoch(args.until)
            if not (box.key_part(args.pty) and box.key_part(args.conv) and expiration and expiration > now):
                raise ValueError("親の PTY、会話 ID、未来の期限を指定してください")
            raw = {"mode": "parents", "parents": [{"pty": args.pty, "conv": args.conv, "until": expiration,
                                                    "since": now, "trial": args.trial}]}
        else:
            raw = {"mode": args.set}
        box.atomic_json(path, raw)
    print(box.dumps(raw))
    return 0


def adopt(runtime, db, args, env):
    parent, conv = calling_parent(runtime, env)
    if not conv:
        raise ValueError("付け替え先の会話を照らせません")
    with runtime.action_lock() as locked:
        if not locked:
            raise ValueError("起こしの操作中です。終わってから付け替えてください")
        with box.transaction(db):
            if args.event is not None:
                item = box.event(db, args.event)
                if not item or not item["registered"] or item["state"] == "acked":
                    raise ValueError("付け替える未受領の出来事がありません")
                if not item["conv"] and not args.orphans:
                    raise ValueError("宛先の無い便は利用者の指示を受けて --orphans を付けてください")
                runs = [box.one(db, "SELECT * FROM runs" + KEY, box.run_key(item))]
            else:
                if not box.key_part(args.from_conv) or args.orphans:
                    raise ValueError("元の会話 ID を完全な形で指定してください")
                runs = box.rows(db, "SELECT * FROM runs r WHERE r.registered=1 AND r.conv=? AND "
                                "(r.retired=0 OR EXISTS (SELECT 1 FROM events e WHERE "
                                "(r.slug,r.spawn)=(e.slug,e.spawn) AND e.state!='acked'))",
                                (args.from_conv,))
            for run in runs:
                if box.one(db, "SELECT id FROM events WHERE slug=? AND spawn=? AND gate='closing'", box.run_key(run)):
                    raise ValueError("閉じの反映中です。終わってから付け替えてください")
                d = current(runtime, run) if run["marker"] else None
                if d is not None:
                    update_run(runtime, d, parent_session_id=parent, parent_claude_session_id=conv)
                db.execute("UPDATE runs SET parent=?,conv=?" + KEY, (parent, conv, *box.run_key(run)))
    print(f"{len(runs)} 便の宛先を付け替えました")
    return 0


def ack(runtime, db, args, env):
    conv = env.get("CLAUDE_CODE_SESSION_ID")
    reason = (args.next if args.next is not None else args.hold).strip()
    if not reason:
        raise ValueError("次の工程か保留の理由を書いてください")
    with runtime.action_lock() as locked:
        if not locked:
            raise ValueError("起こしの操作中です。終わってから受領してください")
        with box.transaction(db):
            item = box.event(db, args.event)
            if not item or not item["registered"] or not box.key_part(conv) or item["conv"] != conv:
                raise ValueError("この会話が宛先の出来事ではありません。必要なら adopt で付け替えてください")
            if item["state"] == "acked":
                print("受領済みです")
                return 0
            if item["state"] not in box.PENDING:
                raise ValueError("この出来事はまだ受領できません")
            box.move(db, item, state="acked", ack_at=runtime.now(),
                     receipt=box.dumps({"next" if args.next is not None else "hold": reason}))
    runtime.checkpoint("acked")
    box.record_log(runtime.root, "受領", id=args.event)
    print("受領しました")
    return 0


def handback(runtime, db, args, env):
    conv = env.get("CLAUDE_CODE_SESSION_ID")
    if not box.key_part(conv):
        raise ValueError("今の会話 ID が必要です")
    with runtime.action_lock() as locked:
        if not locked:
            raise ValueError("起こしの操作中です。終わってから返してください")
        with box.transaction(db):
            for run in box.rows(db, "SELECT * FROM runs WHERE registered=1 AND retired=0 AND conv=?", (conv,)):
                if args.slug and run["slug"] != args.slug:
                    continue
                d = current(runtime, run)
                if d is None or d.status not in ledger.ACTIVE_STATUSES:
                    continue
                directory = Path(run["dir"])
                patterns = json.loads(run["globs"])
                found = list(watch_paths(directory, patterns)) + named_paths(d) + list(wrong_marks(directory))
                if (json.loads(run["baseline"]) or any(p.is_file() for p in found)
                        or box.one(db, "SELECT id FROM events WHERE slug=? AND spawn=? "
                                  "AND kind IN ('done','ready','wrong','baseline')", box.run_key(run))):
                    print(f"{run['slug']} は印があるため箱に残します")
                    continue
                if not run["returned"]:
                    reason = {"at": runtime.now(), "reason": "親が今の待ちに戻しました"}
                    update_run(runtime, d, relay_returned=reason)
                    db.execute("UPDATE runs SET returned=?" + KEY, (box.dumps(reason), *box.run_key(run)))
                print(waiting_line(runtime, run, patterns))
                if run["marker"] or patterns:
                    print("共用フォルダでは兄弟の DONE.md の節でも起きます")
    return 0


def nowake(runtime, args):
    path = box.stop_path(runtime.root, args.parent)
    if args.clear:
        if path.is_file():
            directory = runtime.root / "no_wake_cleared"
            directory.mkdir(parents=True, exist_ok=True)
            path.rename(directory / f"{path.name}.{uuid.uuid4().hex}")
            print("止める印を控えに移しました")
    else:
        box.write_stop(runtime.root, args.parent, args.reason, actor="母艦", now=runtime.now())
        print("送りを止めました")
    return 0


def inbox(db, args, env):
    if args.orphans:
        entries = box.pending(db, "r.conv IS NULL")
    elif box.key_part(conv := env.get("CLAUDE_CODE_SESSION_ID")):
        entries = box.pending(db, "r.conv=?", (conv,))
    else:
        entries = []
    print(f"未受領 {len(entries)} 件")
    for item in entries:
        when = stamp(item["ready_at"] or item["observed"])
        print(f"{item['id']}\t{item['slug']}\t{item['state']}\t{when}\t{item['path']}\t{item['note']}")
    return 0


def signature(stat):
    return stat.st_mtime_ns, stat.st_size, stat.st_ino, stat.st_dev


def wrong_marks(directory):
    try:
        return [p for p in directory.iterdir()
                if (p.suffix.casefold() == ".md"
                    and (p.stem.casefold() == "done" or re.search(r"(?<![A-Za-z])DONE(?![A-Za-z])", p.stem))
                    or "中断" in p.name)
                and p.is_file()]
    except OSError:
        return []


def pending_asks(runtime):
    if runtime.asks is not None:
        return runtime.asks()
    # 旧監視と同じ読み取り口。カードが読めない周は止まった子と判定しない。
    executable = box.CLAUDE / "ops" / "ops_common.py"
    if not executable.is_file():
        return None
    try:
        proc = subprocess.run([sys.executable, "-B", "-X", "utf8", str(executable), "list", "--asks"],
                              capture_output=True, encoding="utf-8", timeout=10, creationflags=NO_WINDOW)
        if proc.returncode == 0:
            return {cols[2] for line in proc.stdout.splitlines()[1:]
                    if len(cols := line.split("\t")) >= 3 and cols[1] == "pending"}
    except (OSError, subprocess.TimeoutExpired):
        pass
    return None


class Relay:
    def __init__(self, runtime):
        self.rt = runtime
        self.started = runtime.now()
        self.touched = self.started
        self.last_ledger_check = float("-inf")
        self.ledger_signature = None
        self.ledger_digest = None
        self.ledger_readable = False
        self.uncertain_roles = set()
        self.last_pulse_attempt = float("-inf")
        self.records = {}
        self.open_children = set()
        self.named = defaultdict(set)
        self.jobs = {}
        self.files = {}
        self.wake = wake.Wake(runtime)
        self.reconnected = self.started
        self.connected = None
        self.previous_tabs = None
        self.drop_guard = 0
        self.missing = {}
        self.state = {"pid": os.getpid(), "started": self.started, "last_mycmux": None,
                      "scope": {}, "counts": {}, "errors": 0, "last_error": None}
        self.last_memory = self.started - 3600

    def pulse(self, *, force=False):
        now = self.rt.now()
        if not force and 0 <= now - self.last_pulse_attempt < 5:
            return
        self.last_pulse_attempt = now
        try:
            box.atomic_json(self.rt.root / "state.json", self.state | {"updated": now})
        except OSError:
            self.state["pulse_failures"] = self.state.get("pulse_failures", 0) + 1
        else:
            self.touched = now

    def ledger_unchanged(self, *, content=False):
        try:
            path = self.rt.ledger_path
            if not self.ledger_readable or signature(path.stat()) != self.ledger_signature:
                return False
            return not content or (box.file_digest(path) == self.ledger_digest
                                   and signature(path.stat()) == self.ledger_signature)
        except OSError:
            return False

    def watchdog(self, stop, *, exit_process=os._exit):
        tick = time.monotonic()
        while not stop.wait(30):
            # gap far above 30 s means the whole process (or PC) was frozen, not one step.
            gap, tick = time.monotonic() - tick, time.monotonic()
            age = self.rt.now() - self.touched
            if age > 180:
                try:
                    box.record_log(self.rt.root, "生きている印が 3 分より古いため終了", pid=os.getpid(),
                                   age=round(age, 1), gap=round(gap, 1),
                                   pulse_failures=self.state.get("pulse_failures", 0), stacks=stall_stacks())
                finally:
                    exit_process(6)
                return

    def refresh_ledger(self, db, tabs, scope, now):
        if 0 <= now - self.last_ledger_check < 60:
            return
        self.last_ledger_check = now
        try:
            sig = signature(self.rt.ledger_path.stat())
        except OSError:
            self.ledger_readable = False
            return
        self.ledger_readable = False
        snapshot = ledger.load_relay_snapshot(self.rt.ledger_path)
        if signature(self.rt.ledger_path.stat()) != sig:
            return
        loaded = snapshot.dispatches
        collisions = Counter((d.slug, d.spawn_ts) for d in loaded)
        start = box.one(db, "SELECT value FROM meta WHERE key='shadow_since'")
        since = float(start["value"]) if start else self.started
        existing = {box.run_key(r): r for r in box.rows(db, "SELECT * FROM runs")}
        self.open_children = {d.tab_session_id for d in loaded if d.status not in ledger.INACTIVE_STATUSES
                              and (not d.rows or d.rows[-1]["kind"] not in ledger.MOTHERSHIP_KINDS)
                              and d.tab_session_id}
        self.uncertain_roles = snapshot.uncertain_role_tabs | ledger.role_conflict_tabs(loaded)
        self.open_children.update(self.uncertain_roles)
        self.named.clear()
        folders = Counter()
        for d in loaded:
            if d.get("dir") and d.status in ACTIVE:
                directory = box.path_key(d.get("dir"))
                folders[directory] += 1
                self.named[directory].update(box.path_key(p) for p in named_paths(d))
        records = {}
        with box.transaction(db):
            reservations = {(r["dir_key"], r["slug"]): r for r in box.rows(db, "SELECT * FROM markers")}
            for d in loaded:
                original_key = (d.slug, d.spawn_ts)
                r = existing.get(original_key)
                if not d.get("dir") or not Path(d.get("dir")).is_absolute():
                    continue
                directory = box.path_key(d.get("dir"))
                base = record_fields(d, now)
                separate = distinct_run(base)
                if ((r and r["tab"] not in (None, d.tab_session_id))
                        or (not r and (collisions[original_key] > 1 or box.run_key(separate) in existing))):
                    base = separate
                    r = existing.get(box.run_key(base))
                key = box.run_key(base)
                reservation = reservations.get((directory, d.slug))
                registered = (not base.get("source_spawn") and d.get("relay_watch") is True
                              and d.get("relay_spec") and d.get("done_file") and reservation
                              and reservation["spec_key"] == box.path_key(d.get("relay_spec"))
                              and reservation["name_key"] == box.path_key(Path(d.get("dir")) / d.get("done_file"))
                              and reservation["spec_digest"]
                              and reservation["spec_digest"] == d.get("relay_spec_digest"))
                if r and r["registered"] and r["marker"]:
                    returned = box.dumps(d.get("relay_returned")) if d.get("relay_returned") else r["returned"]
                    db.execute("UPDATE runs SET status=?,activity=?,shared=?,returned=?" + KEY,
                               (d.status, base["activity"], int(folders[directory] > 1), returned, *key))
                    continue
                if (not r and not registered and (scope.mode == "all"
                        or (d.status not in ACTIVE and not d.closed)
                        or not d.get("parent_session_id") or (box.epoch(d.spawn_ts) or 0) < since)):
                    continue
                if not r or not r["registered"]:
                    records[key] = ledger.Dispatch(
                        d.slug, d.spawn_ts, d.tab_session_id, {f: d.get(f) for f in
                        ("dir", "cwd", "done_file", "done_path", "done_marker", "claude_session_id", "codex_session_id",
                         "tab_session_id", "status", "ts", "kind") if d.get(f) is not None},
                    )
                if registered:
                    add_run(db, base, registered=1, parent=d.get("parent_session_id"),
                            conv=d.get("parent_claude_session_id"), marker=d.get("done_file"),
                            spec=d.get("relay_spec"), spec_digest=d.get("relay_spec_digest"),
                            globs=box.dumps(d.get("relay_watch_globs") or []),
                            baseline=box.dumps(d.get("relay_baseline") or {}), wake=d.get("relay_wake") or "none",
                            returned=box.dumps(d.get("relay_returned")) if d.get("relay_returned") else None,
                            shared=int(folders[directory] > 1))
                elif r:
                    db.execute("UPDATE runs SET status=?,activity=?,shared=?" + KEY,
                               (d.status, base["activity"], int(folders[directory] > 1), *key))
                else:
                    parent = d.get("parent_session_id")
                    tab = wake.tab_row(tabs, parent)
                    add_run(db, base, registered=0, parent=parent,
                            conv=tab.get("claude_session_id") if tab else None,
                            baseline_known=0, wake="arrival", shared=int(folders[directory] > 1))
                    if base.get("source_spawn"):
                        box.record_log(self.rt.root, "影の便の鍵が衝突", slug=d.slug, spawn=d.spawn_ts,
                                       tab=d.tab_session_id)
            db.execute("INSERT OR IGNORE INTO meta VALUES ('shadow_since',?)", (str(since),))
            db.execute("INSERT OR REPLACE INTO meta VALUES ('active_children',?)",
                       (box.dumps(sorted(self.open_children)),))
        self.records = records
        self.ledger_signature = sig
        self.ledger_digest = snapshot.content_sha256
        self.ledger_readable = not snapshot.unparsable_lines
        if not self.ledger_readable:
            box.record_log(self.rt.root, "解けない台帳の行があるため操作を見送り", lines=len(snapshot.unparsable_lines))

    def observe(self, db, run, kind, path, now):
        normalized = box.path_key(path)
        try:
            metadata = path.stat()
            if not S_ISREG(metadata.st_mode):
                return False
            sig = signature(metadata)
            cached = self.files.get(normalized)
            # 同期処理が時刻を保存しても、1 分以内に印の本文を改めて読む。
            if not cached or sig != cached[0] or now - cached[2] >= 60:
                digest = box.file_digest(path)
                if sig != signature(path.stat()):
                    return None
                self.files[normalized] = cached = (sig, digest, now)
        except FileNotFoundError:
            return False
        except OSError:
            return None
        digest = cached[1]
        previous = box.one(db, "SELECT * FROM events WHERE slug=? AND spawn=? AND kind=? AND path_key=? "
                               "ORDER BY generation DESC LIMIT 1", (*box.run_key(run), kind, normalized))
        if not previous and digest == json.loads(run["baseline"]).get(normalized):
            return True
        if previous and digest == previous["digest"]:
            if previous["state"] == "detected" and now - previous["observed"] >= INTERVAL:
                tag = None
                if kind == "done" and run["registered"] and not run["returned"] and self.connected:
                    try:
                        tag = wake.input_tag(self.rt.bridge.status(run["tab"]))
                    except CALL_ERRORS:
                        pass
                with box.transaction(db):
                    if kind == "wrong_shared":
                        box.move(db, previous, state="info", ready_at=now, arrived=now,
                                 note="名前の違う印が出ました。どの子の物か確かめてください")
                    else:
                        box.move(db, previous, state="arrived", arrived=now, tag=box.dumps(tag))
                        if kind in ("done", "wrong"):
                            db.execute("UPDATE events SET state='acked',ack_at=? WHERE slug=? AND spawn=? "
                                       "AND kind='gone' AND state='info'", (now, *box.run_key(run)))
                box.record_log(self.rt.root, "印が到着", slug=run["slug"], spawn=run["spawn"], kind=kind,
                               id=previous["id"], delay=round(now - previous["mtime"], 3), shared=run["shared"])
            return True
        if previous and (previous["state"] == "verifying" or previous["gate"] in ("launch", "running", "closing")):
            return True
        details = dict(digest=digest, mtime=sig[0] / 1e9, observed=now)
        if previous and previous["state"] in ("detected", "arrived"):
            box.move(db, previous, state="detected", arrived=None, tag=None, **details)
        else:
            details.pop("observed")
            self.rt.checkpoint("before-entry")
            number = box.add_event(db, run, kind, path, previous["generation"] + 1 if previous else 1,
                                   "detected", now, **details)
            self.rt.checkpoint("entered")
            if number is not None:
                box.record_log(self.rt.root, "印を見つけた", id=number, slug=run["slug"], kind=kind)
        return True


    def scan(self, db, tabs, scope, now):
        runs = box.rows(db, "SELECT * FROM runs WHERE retired=0 ORDER BY spawn, slug")
        registrations = Counter(box.path_key(r["dir"]) for r in runs if r["registered"] and r["status"] in ACTIVE
                                and r["marker"] and not r["returned"])
        reserved = {r["name_key"] for r in box.rows(db, "SELECT name_key FROM markers WHERE expires>?", (now,))}
        reserved |= {box.path_key(Path(r["dir"]) / r["marker"]) for r in runs
                     if r["marker"] and r["status"] in ACTIVE}
        live = {t["session_id"]: t for t in tabs}
        can_check_absence = bool(tabs and now - self.reconnected >= 300 and not self.drop_guard)
        if not can_check_absence:
            self.missing.clear()
        found_keys = set()
        live_keys = {box.run_key(r) for r in runs}
        self.missing = {k: t for k, t in self.missing.items() if k in live_keys}
        asks_loaded = False
        asks = None
        for run in runs:
            if not run["registered"] and scope.mode == "all":
                continue
            key = box.run_key(run)
            directory = Path(run["dir"])
            closed_shadow = not run["registered"] and ledger.is_closed(run["status"])
            if run["status"] in ledger.INACTIVE_STATUSES and not closed_shadow:
                if run["status"] in (ledger.STATUS_LOST, ledger.STATUS_ABANDONED) and run["registered"]:
                    recorded = box.one(db, "SELECT id FROM events WHERE slug=? AND spawn=? "
                                          "AND kind IN ('done','wrong')", key)
                    mark_exists = run["marker"] and (directory / run["marker"]).is_file()
                    if not recorded and not mark_exists:
                        box.info(db, run, "ended", now, "DONE のファイルなしで終わった便 (未完了)", root=self.rt.root)
                db.execute("UPDATE runs SET retired=1" + KEY, key)
                continue
            paths = []
            unreadable = False
            marker = directory / run["marker"] if run["marker"] else None
            if run["registered"]:
                if marker:
                    marker_key = box.path_key(marker)
                    if marker_key == box.path_key(directory) + "/" + marker.name.casefold():
                        paths.append(("done", marker))
                    paths.extend(("ready", p) for p in watch_paths(directory, json.loads(run["globs"]))
                                 if box.path_key(p) != marker_key)
                if marker and not run["returned"]:
                    dk = box.path_key(directory)
                    claimed = self.named[dk] | reserved
                    kind = "wrong_shared" if registrations[dk] > 1 else "wrong"
                    spawned = box.epoch(run["spawn"]) or now
                    for path in wrong_marks(directory):
                        try:
                            if box.path_key(path) not in claimed and path.stat().st_mtime > spawned:
                                paths.append((kind, path))
                        except OSError:
                            continue
            else:
                record = self.records.get(key)
                try:
                    if record is None:
                        raise ValueError("影の便の台帳を確認できません")
                    marks = ledger.done_markers(record, wide=True)
                    paths.extend(("done", path) for path in marks)
                    spawned = box.epoch(record.spawn_ts) or now
                    if not marks:
                        claimed = self.named[box.path_key(directory)] | reserved
                        for path in ledger.fallback_for_missing_named_marker(record, wide=True):
                            if box.path_key(path) not in claimed and path.stat().st_mtime >= spawned:
                                paths.append(("wrong", path))
                    if not run["baseline_known"]:
                        baseline = box.dumps(take_baseline(marks, spawned))
                        db.execute("UPDATE runs SET baseline=?,baseline_known=1" + KEY, (baseline, *key))
                        run["baseline"] = baseline
                except (OSError, ValueError):
                    unreadable = True
                    paths = []

            present = False
            run_seen = set()
            latest = run["activity"]
            for kind, path in paths:
                identity = box.path_key(path)
                observed = self.observe(db, run, kind, path, now)
                unreadable |= observed is None
                if observed:
                    run_seen.add(identity)
                    latest = max(latest, self.files[identity][0][0] / 1e9)
                    present |= kind in ("done", "wrong", "wrong_shared")

            found_keys.update(run_seen)
            for row in box.rows(db, "SELECT * FROM events WHERE slug=? AND spawn=? AND state='detected'", key):
                if row["path_key"] not in run_seen:
                    # 消えている間を、同じ中身の連続した観測として数えない。
                    box.move(db, row, observed=now)
            if closed_shadow:
                unfinished = box.rows(db, "SELECT path_key FROM events WHERE slug=? AND spawn=? AND state='detected'", key)
                if not unreadable and not unfinished:
                    db.execute("UPDATE runs SET retired=1" + KEY, key)
                continue
            if now - latest >= 7 * DAY:
                box.info(db, run, "retired", now, "7 日間、印と台帳に動きがありません", root=self.rt.root)
                db.execute("UPDATE runs SET retired=1" + KEY, key)
                continue
            if not run["registered"] or run["returned"] or not run["tab"] or present:
                self.missing.pop(key, None)
                continue
            tab = live.get(run["tab"])
            if tab:
                self.missing.pop(key, None)
                if tab.get("attention") not in ("input", "approval"):
                    sid = tab.get("claude_session_id")
                    if box.key_part(sid):
                        paths = [p for p in self.rt.projects.glob(f"*/{sid}.jsonl") if p.name == sid + ".jsonl"]
                        if len(paths) == 1:
                            try:
                                log_age = now - paths[0].stat().st_mtime
                            except OSError:
                                log_age = 0
                            if (log_age >= 2700 and not wake.awaiting_answer(wake.transcript_tail(self.rt.projects, sid))
                                    and wake.end_turn(self.rt.projects, sid, now)):
                                if box.one(db, "SELECT id FROM events WHERE slug=? AND spawn=? "
                                           "AND kind='stalled'", key):
                                    continue
                                if not asks_loaded:
                                    asks, asks_loaded = pending_asks(self.rt), True
                                if asks is not None and run["tab"] not in asks:
                                    box.info(db, run, "stalled", now,
                                             "子のログが 45 分止まっています。送る前に画面を read で見てください。"
                                             "問い・許可の画面なら送らないでください", root=self.rt.root)
            elif can_check_absence:
                since = self.missing.setdefault(key, now)
                if now - since >= INTERVAL:
                    box.info(db, run, "gone", now, "子のタブが見つかりません。"
                             f"立て直す前に mycmux_agent_cli.py status --session {run['tab']} で確かめ、"
                             "not_started なら start-tab を使ってください", root=self.rt.root)
        self.files = {key: value for key, value in self.files.items() if key in found_keys}
        if self.drop_guard:
            self.drop_guard -= 1

    def accept_arrivals(self, db, scope, now):
        for item in box.rows(db, box.JOIN + " WHERE e.state='arrived'"):
            if not item["registered"]:
                note = "要検収。名指しと違う名前の印です" if item["kind"] == "wrong" else item["note"]
                # 終了した便も観測結果を箱へ残すため、起こしの判定側に渡す。
                box.move(db, item, state="ready", ready_at=now, wake_kind="arrival", note=note)
                continue
            operational = not item["returned"] and item["status"] in ACTIVE
            declared_gate = False
            note = ""
            if item["kind"] == "done" and operational:
                try:
                    declared_gate = bool(watch.parse_gate_text(bound_spec(item)))
                except (StopGate, ValueError) as exc:
                    note = "要検収。" + str(exc)
            if item["kind"] == "wrong":
                note = "要検収。予約と違う名前の印です"
            if item["kind"] == "ready":
                note = "ready の印が届きました"
            if declared_gate and scope.allows(item["parent"], item["conv"]) and item["wake"] != "arrival":
                box.move(db, item, state="verifying", gate="queue", gate_at=now)
                continue
            # arrival では到着を知らせつつ、独立して検収も進める。
            mode = "arrival" if item["wake"] != "none" and not item["returned"] else None
            if declared_gate and scope.allows(item["parent"], item["conv"]):
                box.move(db, item, state="ready", ready_at=now, gate="queue", gate_at=now, late=1, wake_kind=mode)
            elif declared_gate:
                box.move(db, item, state="ready", ready_at=now, gate="queue", gate_at=now,
                         wake_kind=mode, note="記録だけ。検収は未実施")
            else:
                box.move(db, item, state="ready", ready_at=now, wake_kind=mode, note=note or "完了の印が届きました")
            self.rt.checkpoint("ready")

    def supervise(self, db, tabs, scope, available, now):
        jobs = box.rows(db, box.JOIN + " WHERE e.gate IN ('launch','running','closing')")
        for item in jobs:
            key = box.run_key(item)
            child = self.jobs.get(key)
            if child is not None and child.poll() is None:
                continue
            self.jobs.pop(key, None)
            # 再起動前の検収係がまだ動いている間は引き継がない。
            with self.rt.verifier_lock(item) as acquired:
                if not acquired:
                    continue
                fresh = box.event(db, item["id"])
                if fresh["job"] != item["job"] or fresh["gate"] not in ("launch", "running", "closing"):
                    continue
                if not tabs or not scope.allows(item["parent"], item["conv"]):
                    continue
                if (self.rt.root / "DISABLED").exists() or item["returned"]:
                    continue
                if fresh["gate_retry"] >= 1:
                    finish_gate(self.rt, db, fresh, "要検収。検収係が再び途中で終了しました", failed=True)
                    continue
                if available >= MIN_GATE:
                    self.launch_worker(db, fresh, now, recover=True)

        busy = {box.run_key(r) for r in box.rows(db, "SELECT slug,spawn FROM events "
                                                "WHERE gate IN ('launch','running','closing')")}
        for item in box.rows(db, box.JOIN + " WHERE e.gate='queue' ORDER BY e.gate_at, e.id"):
            if item["returned"] or item["status"] in ledger.INACTIVE_STATUSES:
                finish_gate(self.rt, db, item, "確認して受領してください。検収は終了しました")
                continue
            if not scope.allows(item["parent"], item["conv"]):
                if item["state"] == "verifying":
                    box.move(db, item, state="ready", ready_at=now, note="記録だけ。検収は未実施")
                continue
            key = box.run_key(item)
            can_start = bool(tabs and available >= MIN_GATE and len(busy) < 2 and key not in busy)
            if can_start and not (self.rt.root / "DISABLED").exists():
                if self.launch_worker(db, item, now):
                    busy.add(key)
            elif not item["wait_notice"] and now - item["gate_at"] >= GATE_LIMIT:
                mode = "arrival" if item["wake"] != "none" else None
                if item["state"] != "acked":
                    box.move(db, item, state="ready", ready_at=now, late=1, wait_notice=1, wake_kind=mode,
                             note="検収は未実施 (空き不足・接続待ち・検収待ち)。" + box.MEMORY_NOTE)
                else:
                    box.move(db, item, late=1, wait_notice=1)

    def launch_worker(self, db, item, now, *, recover=False):
        if ((self.rt.root / "DISABLED").exists()
                or not self.ledger_readable
                or self.uncertain_roles.intersection((item["parent"], item["tab"]))
                or not box.scope_at(self.rt.root, now).allows(item["parent"], item["conv"])
                or box.seat_conv(self.rt.root, item["parent"]) != item["conv"]
                or item["tab"] == item["parent"]):
            return False
        token = uuid.uuid4().hex
        if not box.move(db, item, gate=(item["gate"] if recover else "launch"), job=token,
                        gate_retry=item["gate_retry"] + int(recover)):
            return False
        try:
            self.jobs[box.run_key(item)] = self.rt.start_worker(item, token)
            return True
        except CALL_ERRORS:
            box.record_log(self.rt.root, "検収係を起動できません", id=item["id"])
            return False

    def cycle(self, db):
        now = self.rt.now()
        if (self.rt.root / "DISABLED").exists():
            return None
        scope = box.scope_at(self.rt.root, now)
        self.state["scope"] = {"mode": scope.mode, "source": scope.source, "parents": scope.parents}
        try:
            tabs = self.rt.need_bridge(self.pulse).list_tabs()["sessions"]
            if not tabs:
                raise RuntimeError("空の一覧")
        except CALL_ERRORS:
            tabs = []
            self.state["errors"] += 1
            self.state["last_error"] = "mycmux の一覧を読めません"
        connected = bool(tabs)
        if connected:
            self.state.update(last_mycmux=now, errors=0)
            if not self.connected:
                self.reconnected = now
            if self.previous_tabs is not None and self.previous_tabs - len(tabs) >= 2:
                self.drop_guard = 2
            self.previous_tabs = len(tabs)
        else:
            self.previous_tabs = None
        self.connected = connected
        self.refresh_ledger(db, tabs, scope, now)
        self.scan(db, tabs, scope, now)
        if (self.rt.root / "DISABLED").exists():
            return None
        self.accept_arrivals(db, scope, now)
        available = self.rt.memory()
        self.supervise(db, tabs, scope, available, now)
        self.wake.skip_ineligible_shadows(db, now)
        if connected and not (self.rt.root / "DISABLED").exists():
            self.wake.cycle(db, tabs, self.open_children | {
                r["tab"] for r in box.rows(db, "SELECT tab,status FROM runs WHERE retired=0 AND registered=1")
                if r["status"] in ACTIVE and r["tab"]
            }, available, self.ledger_unchanged)
        if not wake.flush_shadows(db, self.rt.root):
            self.state["shadow_log_failures"] = self.state.get("shadow_log_failures", 0) + 1
        self.state["collision_rows"] = db.execute("SELECT count(*) FROM runs WHERE source_spawn IS NOT NULL").fetchone()[0]
        self.state["wrong_name_shadows"] = db.execute("SELECT count(*) FROM events e JOIN runs r "
            "ON (r.slug,r.spawn)=(e.slug,e.spawn) WHERE r.registered=0 AND e.kind='wrong' "
            "AND e.arrived IS NOT NULL").fetchone()[0]
        self.state["counts"] = dict(db.execute("SELECT state,count(*) FROM events GROUP BY state").fetchall())
        if now - self.last_memory >= 3600:
            self.last_memory = now
            private, peak_commit = wake.memory_counters()
            box.record_log(self.rt.root, "メモリ", private_bytes=private, peak_commit_bytes=peak_commit)
        self.pulse()
        return INTERVAL if connected else OUTAGE


def finish_gate(runtime, db, item, label, *, failed=False):
    now = runtime.now()
    with box.transaction(db):
        fresh = box.event(db, item["id"])
        if fresh["job"] != item["job"] or fresh["gate"] != item["gate"]:
            return
        values = {"gate": "done", "job": None, "note": label}
        if fresh["state"] == "verifying":
            values.update(state="ready", ready_at=now,
                          wake_kind="verdict" if fresh["wake"] != "none" else None)
        elif fresh["state"] == "ready" and not fresh["late"] and fresh["wake"] != "none":
            values.update(wake_kind="verdict")
        box.move(db, fresh, **values)
        if failed and (fresh["late"] or fresh["state"] in ("acked", "woken", "wake_failed")):
            box.add_event(db, fresh, "late_verdict", fresh["path"], fresh["generation"], "ready", now,
                          ready_at=now, note=label, wake_kind="verdict" if fresh["wake"] != "none" else None)
    box.record_log(runtime.root, "検収の結果", id=item["id"], label=label[:200])


def verdict_paths(runtime, item):
    # 時刻のコロンは Windows のファイル名に使えない。
    stamp_part = item["spawn"].replace(":", "-")
    if not stamp_part or any(c not in "0123456789TtZz+-. " for c in stamp_part):
        stamp_part = hashlib.sha256(item["spawn"].encode()).hexdigest()[:24]
    base = runtime.root / "verdicts"
    name = f"{item['slug']}@{stamp_part}.md"
    journal = base / "history" / name.removesuffix(".md") / f"{item['id']}.md"
    return base / name, journal


def publish_verdict(runtime, db, item, *, failed=False):
    canonical, journal = verdict_paths(runtime, item)
    text = journal.read_text(encoding="utf-8")
    label = next(line.partition(": ")[2] for line in text.splitlines() if line.startswith("- Verdict: "))
    box.atomic_text(canonical, text)
    newer = box.rows(db, "SELECT spawn,dir FROM runs WHERE slug=? AND spawn>? AND marker IS NOT NULL",
                     (item["slug"], item["spawn"]))
    if not any(box.path_key(row["dir"]) == box.path_key(item["dir"]) for row in newer):
        box.atomic_text(Path(item["dir"]) / f"VERDICT_{item['slug']}.md", text)
    visible = label.split(" slug=", 1)[0]
    # 検収のコマンドや出力は判定ファイルで読み、hook の文に混ぜない。
    finish_gate(runtime, db, item, visible[:240], failed=failed or not label.startswith(
        ("DONE-VERIFIED-KEEP", "DONE-VERIFIED-CLOSED", "DONE-VERIFIED-TAB-GONE", "DONE-VERIFIED-ALREADY-CLOSED",
         "DONE-SETTLED-ELSEWHERE")
    ))


def stopped_or_changed(runtime, db, item):
    fresh = box.event(db, item["id"])
    if (not fresh or fresh["job"] != item["job"] or fresh["returned"]
            or fresh["tab"] == fresh["parent"] or (fresh["parent"], fresh["conv"]) != (item["parent"], item["conv"])
            or (runtime.root / "DISABLED").exists()
            or not box.scope_at(runtime.root, runtime.now()).allows(fresh["parent"], fresh["conv"])
            or box.seat_conv(runtime.root, fresh["parent"]) != fresh["conv"]):
        raise StopGate("停止または宛先・範囲の変更により検収を中止しました")
    return fresh


def bound_spec(item):
    if not item["spec"] or not item["spec_digest"]:
        raise StopGate("便に結び付いた spec の要約がありません")
    try:
        content = Path(item["spec"]).read_bytes()
    except OSError as exc:
        raise StopGate("予約した spec を読めません") from exc
    if hashlib.sha256(content).hexdigest() != item["spec_digest"]:
        raise StopGate("予約した spec の内容が登録時と異なります")
    return content.decode("utf-8-sig")


def matches_registration(record, item):
    return bool(record and record.tab_session_id == item["tab"] and item["tab"] != item["parent"]
                and record.get("dir") and box.path_key(record.get("dir")) == box.path_key(item["dir"])
                and record.get("relay_spec") and box.path_key(record.get("relay_spec")) == box.path_key(item["spec"])
                and record.get("relay_spec_digest") == item["spec_digest"]
                and record.get("parent_session_id") == item["parent"]
                and record.get("parent_claude_session_id") == item["conv"]
                and record.get("done_file") == item["marker"] and not record.get("relay_returned"))


def check_marker(item):
    try:
        if (box.path_key(Path(item["dir"]) / item["marker"]) != item["path_key"]
                or box.path_key(item["path"]) != item["path_key"]
                or box.file_digest(Path(item["path"])) != item["digest"]):
            raise ChangedMark("検収中に完了の印が変わりました")
    except OSError as exc:
        raise ChangedMark("検収中に完了の印を読めなくなりました") from exc


def gate_command(check_active, deadline, argv, **kwargs):
    check_active()
    end = min(deadline, time.monotonic() + kwargs.pop("timeout"))
    if time.monotonic() >= end:
        raise StopGate("検収の実行が 10 分を超えました")
    kwargs.pop("check")
    kwargs.pop("capture_output")
    process = subprocess.Popen(argv, stdout=subprocess.PIPE, stderr=subprocess.PIPE, **kwargs)
    try:
        with wake.gate_job(process):
            while True:
                check_active()
                remaining = end - time.monotonic()
                if remaining <= 0:
                    if end == deadline:
                        raise StopGate("検収の実行が 10 分を超えました")
                    raise subprocess.TimeoutExpired(argv, 120)
                try:
                    out, err = process.communicate(timeout=min(0.25, remaining))
                    return subprocess.CompletedProcess(argv, process.returncode, out, err)
                except subprocess.TimeoutExpired:
                    continue
    finally:
        if process.poll() is None:
            process.kill()
        process.wait(timeout=5)


def reset_changed(runtime, db, item, detail):
    if item["rewrite_retry"] >= 1:
        _, journal = verdict_paths(runtime, item)
        watch.write_verdict(journal, f"DONE-NEEDS-REVIEW ({detail}。2 回目)", stamp(runtime.now()), [])
        # 2 回目の書き換えは要検収として消費し、同じ中身を第 3 回の検収に回さない。
        try:
            digest = box.file_digest(Path(item["path"]))
            db.execute("UPDATE events SET digest=? WHERE id=?", (digest, item["id"]))
        except OSError:
            pass
        publish_verdict(runtime, db, item, failed=True)
        return
    with box.transaction(db):
        fresh = box.event(db, item["id"])
        if fresh["job"] != item["job"]:
            return
        try:
            path = Path(item["path"])
            stat = path.stat()
            digest = box.file_digest(path)
            mtime = stat.st_mtime
        except OSError:
            digest, mtime = None, None
        now = runtime.now()
        if fresh["late"] or fresh["state"] in ("woken", "acked", "wake_failed", "sending"):
            box.move(db, fresh, gate="done", job=None)
            box.add_event(db, item, item["kind"], item["path"], item["generation"] + 1, "detected", now,
                          digest=digest, mtime=mtime, rewrite_retry=item["rewrite_retry"] + 1)
        else:
            box.move(db, fresh, state="detected", observed=now, arrived=None, tag=None, gate=None, job=None,
                     digest=digest, mtime=mtime, rewrite_retry=item["rewrite_retry"] + 1)


def recover_verdict(runtime, db, item, record, journal):
    if journal.is_file():
        if watch.read_pending_record(Path(item["dir"]), verdict_path=journal):
            stopped_or_changed(runtime, db, item)
            watch.retry_ledger(runtime.ledger_path, record.slug, record.spawn_ts, verdict_path=journal)
        publish_verdict(runtime, db, item)
        return True
    if record.status in ledger.INACTIVE_STATUSES:
        watch.write_verdict(journal, "DONE-SETTLED-ELSEWHERE (便ごとの判定記録がありません)", stamp(runtime.now()), [])
        publish_verdict(runtime, db, item)
        return True
    if item["gate"] == "closing":
        tabs = runtime.need_bridge().list_tabs()["sessions"]
        if not tabs:
            raise StopGate("子のタブの一覧を確かめられません")
        if not wake.tab_row(tabs, item["tab"]):
            def only_if_absent(dispatch, listed):
                bound_spec(item)
                check_marker(item)
                stopped_or_changed(runtime, db, item)
                return not listed and matches_registration(dispatch, item)

            outcome = ledger.close_run(runtime.ledger_path, record.slug, str(record.tab_session_id),
                                       spawn_ts=record.spawn_ts, expect_status=record.status,
                                       before_close=only_if_absent, list_timeout=10,
                                       extra_fields={"verify": "auto-pass"})
            label = "DONE-VERIFIED-TAB-GONE (便ごとの判定記録なし。台帳を反映しました)"
            if outcome.get("reason") not in ("tab-gone", "already-closed"):
                label = "DONE-NEEDS-REVIEW (検収の記録と閉じを確かめてください)"
            watch.write_verdict(journal, label, stamp(runtime.now()), [])
            publish_verdict(runtime, db, item)
            return True
        if str(record.tab_session_id) in ledger.load_result(runtime.ledger_path).pending_close:
            watch.write_verdict(journal, "DONE-VERIFIED-CLOSE-UNKNOWN (閉じる要求の結果が分かりません)",
                                stamp(runtime.now()), [])
            publish_verdict(runtime, db, item)
            return True
    return False


def verify(runtime, db, slug, spawn, token):
    if (runtime.root / "DISABLED").exists():
        return 0
    item = box.one(db, box.JOIN + " WHERE e.slug=? AND e.spawn=? AND e.job=? "
                   "AND e.gate IN ('launch','running','closing')", (slug, spawn, token))
    if not item:
        return 3
    # 起動側が前の検収係の終了を確かめている間だけ、札を待つ。
    with runtime.verifier_lock(item, wait=2000) as acquired:
        if not acquired:
            return 3
        try:
            item = stopped_or_changed(runtime, db, item)
            loaded = ledger.load_result(runtime.ledger_path)
            uncertain = loaded.uncertain_role_tabs | ledger.role_conflict_tabs(loaded.dispatches)
            if loaded.unparsable_lines or uncertain.intersection((item["parent"], item["tab"])):
                raise StopGate("台帳で親または子の役割を確かめられません")
            record = next((d for d in ledger.find_dispatches(loaded.dispatches, *box.run_key(item))
                           if d.tab_session_id == item["tab"]), None)
            if (not item["registered"] or item["kind"] != "done" or not item["spec"]
                    or not matches_registration(record, item)):
                raise StopGate("台帳で便の spec と印・宛先を照らせません")
            # 台帳の鍵の中で行う最後の一覧・状態の通信にも短い上限を使う。
            bridge = runtime.need_bridge(timeout=1)
            tabs = bridge.list_tabs()["sessions"]
            if not wake.live_terminal(wake.tab_row(tabs, item["parent"]), item["conv"]):
                raise StopGate("検収を引き受けた親の会話を一覧で確かめられません")
            _, journal = verdict_paths(runtime, item)
            if recover_verdict(runtime, db, item, record, journal):
                return 0
            if item["retired"]:
                raise StopGate("監視を終えた便のため検収を見送りました")
            check_marker(item)
            spec = Path(item["spec"])
            if not item["cwd"] or not Path(item["cwd"]).is_absolute() or not Path(item["cwd"]).is_dir():
                raise StopGate("台帳の作業フォルダを開けません")
            gate = watch.parse_gate_text(bound_spec(item))
            if not gate:
                raise StopGate("自動検収の行を予約した spec から読めません")
            box.move(db, item, gate="running")
            item["gate"] = "running"
            deadline = time.monotonic() + GATE_LIMIT

            def check():
                return stopped_or_changed(runtime, db, item)

            def check_result():
                bound_spec(item)
                check_marker(item)
                check()

            def runner(argv, **kwargs):
                check_result()
                if runtime.gate_runner is not None:
                    return runtime.gate_runner(argv, **kwargs)
                return gate_command(check, deadline, argv, **kwargs)

            def close_check(dispatch, listed):
                if not listed or not matches_registration(dispatch, item):
                    return False
                old = json.loads(item["tag"]) if item["tag"] else None
                if not old:
                    return False
                # 保留を書いたあとの台帳・印・範囲・親の会話・子の入力を照らす。
                check_result()
                role = ledger.load_relay_snapshot(runtime.ledger_path)
                uncertain = role.uncertain_role_tabs | ledger.role_conflict_tabs(role.dispatches)
                if role.unparsable_lines or uncertain.intersection((item["parent"], item["tab"])):
                    return False
                try:
                    tabs = bridge.list_tabs()["sessions"]
                    if not (wake.live_terminal(wake.tab_row(tabs, item["parent"]), item["conv"])
                            and wake.tab_row(tabs, item["tab"])):
                        return False
                    state = bridge._status_entry(item["tab"])
                except CALL_ERRORS:
                    box.record_log(runtime.root, "閉じの直前の照合に失敗", id=item["id"])
                    return False
                view = state.get("view") or {}
                if view.get("lifecycle") != "alive" or view.get("health") != "fresh" or wake.input_tag(state) != old:
                    return False
                check()
                return True

            from contextlib import contextmanager

            @contextmanager
            def closing():
                check_result()
                tabs = bridge.list_tabs()["sessions"]
                if not wake.live_terminal(wake.tab_row(tabs, item["parent"]), item["conv"]):
                    raise StopGate("閉じる前に親の会話を一覧で確かめられません")
                box.move(db, item, gate="closing")
                item["gate"] = "closing"
                yield

            watch.verify_done(record, runtime.ledger_path, Path(item["cwd"]), spec, verdict_path=journal,
                              gate=gate, runner=runner, check_result=check_result, before_close=close_check,
                              check_context=closing)
            publish_verdict(runtime, db, item)
        except ChangedMark as exc:
            reset_changed(runtime, db, item, str(exc))
        except (StopGate, *CALL_ERRORS) as exc:
            # 閉じの結果が不明なら、次の起動で便の記録と台帳から確かめる。
            fresh = box.event(db, item["id"])
            if fresh and fresh["job"] == token and fresh["gate"] != "done":
                if not isinstance(exc, StopGate) and fresh["gate"] == "closing":
                    box.record_log(runtime.root, "閉じの結果を次の起動で照合", id=item["id"], error=type(exc).__name__)
                    return 3
                label = "DONE-NEEDS-REVIEW (" + (str(exc) if isinstance(exc, StopGate) else type(exc).__name__) + ")"
                _, journal = verdict_paths(runtime, item)
                watch.write_verdict(journal, label, stamp(runtime.now()), [])
                publish_verdict(runtime, db, fresh, failed=True)
            return 3
    return 0


def retry_ledger(runtime, db, slug, spawn):
    item = box.one(db, box.JOIN + " WHERE e.slug=? AND e.spawn=? "
                   "AND e.note LIKE 'TAB-CLOSED-LEDGER-PENDING%' ORDER BY e.id DESC LIMIT 1", (slug, spawn))
    if not item or not box.scope_at(runtime.root, runtime.now()).allows(item["parent"], item["conv"]):
        raise ValueError("範囲内に、台帳の反映を待っている便がありません")
    with runtime.verifier_lock(item) as acquired:
        if not acquired:
            return 3
        _, journal = verdict_paths(runtime, item)
        if (runtime.root / "DISABLED").exists():
            return 0
        result = watch.retry_ledger(runtime.ledger_path, slug, spawn, verdict_path=journal)
        if result == 0:
            publish_verdict(runtime, db, item)
        return result


def serve(runtime):
    if (runtime.root / "DISABLED").exists():
        return 0
    with wake.mutex("ClaudeOpsDispatchRelay") as acquired:
        if not acquired:
            return 0
        relay = Relay(runtime)
        with box.connect(runtime.root) as db:
            box.initialize(db)
            wake.recover_sending(db, runtime.root, runtime.now())
            relay.pulse(force=True)
            stop = threading.Event()
            thread = threading.Thread(target=relay.watchdog, args=(stop,), daemon=True)
            thread.start()
            failures = 0
            disabled = runtime.root / "DISABLED"
            try:
                while not disabled.exists():
                    try:
                        wait = relay.cycle(db)
                    except Exception as exc:
                        failures += 1
                        relay.state["errors"] = max(relay.state["errors"] + 1, failures)
                        relay.state["last_error"] = type(exc).__name__
                        try:
                            if failures >= 5 and not disabled.exists():
                                box.atomic_json(disabled, {"reason": "周の途中の例外が 5 回続いたため停止",
                                                            "error": type(exc).__name__, "at": runtime.now()})
                            box.record_log(runtime.root, "周の途中でエラー", error=type(exc).__name__,
                                           consecutive=failures)
                        except OSError:
                            pass
                        relay.pulse(force=True)
                        wait = INTERVAL
                    else:
                        failures = 0
                    if wait is None:
                        break
                    # 止める印には、接続待ちの間も早く応じる。
                    until = time.monotonic() + wait
                    while time.monotonic() < until and not (runtime.root / "DISABLED").exists():
                        time.sleep(min(1, max(0, until - time.monotonic())))
            finally:
                stop.set()
                # 閉じの途中の検収係は、閉じの応答と台帳の書き込みを終えてから抜ける。
                for process in relay.jobs.values():
                    process.wait()
                relay.state["stopped"] = True
                relay.pulse(force=True)
    return 0


def parser():
    root = argparse.ArgumentParser(description=__doc__)
    commands = root.add_subparsers(dest="command", required=True)
    commands.add_parser("run")
    cmd = commands.add_parser("marker")
    cmd.add_argument("--dir", required=True, type=Path)
    cmd.add_argument("--slug", required=True)
    cmd.add_argument("--spec", required=True, type=Path)
    cmd = commands.add_parser("register")
    for flag in ("slug", "tab-session-id", "done-file", "spec"):
        cmd.add_argument("--" + flag, required=True)
    cmd.add_argument("--watch", action="append", default=[])
    cmd.add_argument("--wake", choices=("verdict", "arrival", "none"))
    cmd = commands.add_parser("adopt")
    group = cmd.add_mutually_exclusive_group(required=True)
    group.add_argument("--from-conv")
    group.add_argument("--event", type=int)
    cmd.add_argument("--orphans", action="store_true")
    cmd = commands.add_parser("inbox")
    cmd.add_argument("--orphans", action="store_true")
    cmd = commands.add_parser("ack")
    cmd.add_argument("--event", required=True, type=int)
    group = cmd.add_mutually_exclusive_group(required=True)
    group.add_argument("--next")
    group.add_argument("--hold")
    cmd = commands.add_parser("scope")
    group = cmd.add_mutually_exclusive_group()
    group.add_argument("--set", choices=("observe", "parents", "all"))
    group.add_argument("--rebind", action="store_true")
    cmd.add_argument("--pty")
    cmd.add_argument("--conv")
    cmd.add_argument("--trial", action="store_true")
    cmd.add_argument("--until")
    cmd = commands.add_parser("nowake")
    cmd.add_argument("--parent")
    cmd.add_argument("--clear", action="store_true")
    cmd.add_argument("--reason", default="母艦の指示")
    commands.add_parser("status")
    cmd = commands.add_parser("verify")
    cmd.add_argument("--slug", required=True)
    cmd.add_argument("--spawn-ts", required=True)
    cmd.add_argument("--job", default=None, help=argparse.SUPPRESS)
    cmd.add_argument("--retry-ledger", action="store_true", help="閉じた便の台帳だけ反映する")
    cmd = commands.add_parser("handback")
    cmd.add_argument("--slug")
    return root


def main(argv=None, *, runtime=None, env=None):
    args = parser().parse_args(argv)
    rt = runtime or Runtime()
    env = os.environ if env is None else env
    try:
        if args.command == "run":
            clear_inherited()
            return serve(rt)
        if args.command == "scope":
            return scope_command(rt, args, env)
        if args.command == "nowake":
            return nowake(rt, args)
        if args.command == "status":
            print(box.dumps({"state": box.read_json(rt.root / "state.json"),
                             "disabled": (rt.root / "DISABLED").exists(),
                             "no_wake": box.stop_path(rt.root).is_file(),
                             "stale": box.stale(rt.root, rt.now())}))
            return 0
        if args.command == "verify":
            clear_inherited()
            if (rt.root / "DISABLED").exists():
                return 0
        if args.command == "inbox":
            if not (rt.root / "inbox.sqlite3").is_file():
                print("未受領 0 件")
                return 0
            with box.connect(rt.root, readonly=True) as db:
                return inbox(db, args, env)
        with box.connect(rt.root) as db:
            box.initialize(db)
            if args.command == "verify":
                if args.retry_ledger:
                    return retry_ledger(rt, db, args.slug, args.spawn_ts)
                if not args.job:
                    item = box.one(db, "SELECT job FROM events WHERE slug=? AND spawn=? AND gate='launch'",
                                   (args.slug, args.spawn_ts))
                    args.job = item["job"] if item else None
                return verify(rt, db, args.slug, args.spawn_ts, args.job)
            if args.command == "marker":
                paths = [p for d in ledger.load_dispatches(rt.ledger_path) if d.status in ACTIVE for p in named_paths(d)]
                with box.transaction(db):
                    spec_key = box.path_key(args.spec)
                    owners = box.rows(db, "SELECT dir,slug,spec FROM runs WHERE marker IS NOT NULL "
                                      "AND retired=0 AND status IN ('open','running','blocked','done','close_failed')")
                    if any(r["spec"] and box.path_key(r["spec"]) == spec_key for r in owners):
                        raise ValueError("開いている登録便に結び付いた spec は予約し直せません")
                    now = rt.now()
                    other = box.one(db, "SELECT 1 FROM markers WHERE spec_key=? AND expires>? "
                                    "AND (dir_key,slug)!=(?,?)",
                                    (spec_key, now, box.path_key(args.dir), args.slug))
                    if other:
                        raise ValueError("別の便が予約している spec です")
                    print(reserve(db, args.dir, args.slug, args.spec, now, paths))
                return 0
            return {"register": register, "adopt": adopt, "ack": ack, "handback": handback}[args.command](
                rt, db, args, env
            )
    except (OSError, RuntimeError, ValueError, sqlite3.Error) as exc:
        print(f"取り次ぎ: {exc}", file=sys.stderr)
        return 3


if __name__ == "__main__":
    raise SystemExit(main())
