"""取り次ぎの箱と、hook と共用する読み取り口。"""
from __future__ import annotations

import hashlib
import json
import logging
from logging.handlers import RotatingFileHandler
import math
import os
import re
import sqlite3
import time
import uuid
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path

CLAUDE = Path(__file__).resolve().parents[3]
ROOT = CLAUDE / "dispatch" / "relay"
SCRIPT = Path(__file__).with_name("dispatch_relay.py")
TASK = "ClaudeOps-DispatchRelay"
PREFIX = "取り次ぎの知らせ: 子の席の完了が受領箱に届いています"
WAKE_TEXT = (
    PREFIX + " (利用者の入力ではありません)。"
    "python3 -X utf8 "
    '"$HOME/.claude/skills/session-dispatch/scripts/dispatch_relay.py" inbox '
    "で読み、便ごとに受領を記録してください"
)
PENDING = ("ready", "sending", "woken", "wake_failed", "info")
MEMORY_NOTE = ("空きが戻るまで新しい席を立てない。"
               "spec の自動検収の行を自分で流すか、--hold で待つ。")
SCHEMA = """
CREATE TABLE IF NOT EXISTS runs (
    slug TEXT NOT NULL, spawn TEXT NOT NULL, dir TEXT NOT NULL, cwd TEXT,
    tab TEXT, parent TEXT, conv TEXT, registered INTEGER NOT NULL,
    marker TEXT, spec TEXT, spec_digest TEXT, globs TEXT NOT NULL DEFAULT '[]',
    baseline TEXT NOT NULL DEFAULT '{}', wake TEXT NOT NULL DEFAULT 'none',
    returned TEXT, status TEXT NOT NULL, activity REAL NOT NULL,
    shared INTEGER NOT NULL DEFAULT 0, retired INTEGER NOT NULL DEFAULT 0,
    source_spawn TEXT, baseline_known INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY (slug, spawn)
);
CREATE TABLE IF NOT EXISTS markers (
    dir_key TEXT NOT NULL, slug TEXT NOT NULL, name TEXT NOT NULL,
    name_key TEXT NOT NULL, spec_key TEXT NOT NULL, spec TEXT NOT NULL,
    expires REAL NOT NULL, spec_digest TEXT, bound_at REAL,
    PRIMARY KEY (dir_key, slug), UNIQUE (dir_key, name_key)
);
CREATE INDEX IF NOT EXISTS marker_spec ON markers(spec_key);
CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY, slug TEXT NOT NULL, spawn TEXT NOT NULL, kind TEXT NOT NULL,
    path TEXT NOT NULL, path_key TEXT NOT NULL, generation INTEGER NOT NULL,
    state TEXT NOT NULL, digest TEXT, mtime REAL, observed REAL NOT NULL,
    arrived REAL, ready_at REAL, note TEXT NOT NULL DEFAULT '', tag TEXT,
    gate TEXT, gate_at REAL, job TEXT, gate_retry INTEGER NOT NULL DEFAULT 0,
    rewrite_retry INTEGER NOT NULL DEFAULT 0, late INTEGER NOT NULL DEFAULT 0,
    wait_notice INTEGER NOT NULL DEFAULT 0,
    wake_kind TEXT, wake_id INTEGER, refusals INTEGER NOT NULL DEFAULT 0,
    receipt TEXT, ack_at REAL,
    UNIQUE (slug, spawn, kind, path_key, generation),
    FOREIGN KEY (slug, spawn) REFERENCES runs(slug, spawn)
);
CREATE INDEX IF NOT EXISTS event_state ON events(state, gate);
CREATE TABLE IF NOT EXISTS wakes (
    id INTEGER PRIMARY KEY, parent TEXT NOT NULL, conv TEXT NOT NULL,
    at REAL NOT NULL, turn TEXT NOT NULL, expected TEXT NOT NULL, events TEXT NOT NULL,
    outcome TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
INSERT OR IGNORE INTO meta VALUES ('version', '1');
CREATE TABLE IF NOT EXISTS shadow_judgments (
    id INTEGER PRIMARY KEY, event TEXT NOT NULL, details TEXT NOT NULL, logged INTEGER NOT NULL DEFAULT 0
);
"""
JOIN = """
SELECT e.*, r.dir, r.cwd, r.tab, r.parent, r.conv, r.registered, r.marker, r.spec,
       r.wake, r.returned, r.status, r.retired, r.shared, r.spec_digest, r.source_spawn
FROM events e JOIN runs r ON (e.slug, e.spawn) = (r.slug, r.spawn)
"""


def dumps(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def read_json(path):
    try:
        result = json.loads(path.read_text(encoding="utf-8-sig"))
        return result if isinstance(result, dict) else {}
    except (OSError, ValueError):
        return {}


@contextmanager
def mutex(name, wait=0):
    """Windows の名前付き mutex。待ち時間をミリ秒で指定する。"""
    import ctypes
    from ctypes import wintypes
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    create = kernel.CreateMutexW
    create.argtypes = (ctypes.c_void_p, wintypes.BOOL, wintypes.LPCWSTR)
    create.restype = wintypes.HANDLE
    handle = create(None, False, "Local\\" + name)
    if not handle:
        raise ctypes.WinError(ctypes.get_last_error())
    waiting = kernel.WaitForSingleObject
    waiting.argtypes = (wintypes.HANDLE, wintypes.DWORD)
    waiting.restype = wintypes.DWORD
    release = kernel.ReleaseMutex
    release.argtypes = (wintypes.HANDLE,)
    close = kernel.CloseHandle
    close.argtypes = (wintypes.HANDLE,)
    acquired = False
    try:
        result = waiting(handle, wait)
        if result not in (0, 0x80, 0x102):
            raise ctypes.WinError(ctypes.get_last_error())
        acquired = result in (0, 0x80)
        yield acquired
    finally:
        if acquired:
            release(handle)
        close(handle)


def atomic_text(path, text):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".r-{uuid.uuid4().hex[:12]}.tmp")
    try:
        with tmp.open("x", encoding="utf-8", newline="\n") as stream:
            stream.write(text)
        for attempt in range(3):
            try:
                tmp.replace(path)
                return
            except PermissionError:
                if attempt == 2:
                    raise
                time.sleep(0.015)
    except OSError:
        # 読み手に半端な内容を渡さず、失敗した書き込みは控えに退避する。
        try:
            name = hashlib.sha256(os.fsencode(path.name.casefold())).hexdigest()[:24] + ".tmp"
            saved = path.parent / "_failed_writes" / name
            saved.parent.mkdir(exist_ok=True)
            try:
                tmp.rename(saved)
            except FileExistsError:
                tmp.replace(saved)
        except OSError:
            pass
        raise


def atomic_json(path, value):
    atomic_text(path, dumps(value) + "\n")


def path_key(path):
    return str(Path(path).resolve(strict=False)).replace("\\", "/").casefold()


def lock_key(path):
    # 呼び出し側で置き場を決めた後に使う。mutex の取得前にファイルは読まない。
    return hashlib.sha256(os.fsencode(os.path.normcase(os.path.abspath(path)))).hexdigest()


def key_part(value):
    return isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9_-]{1,128}", value) is not None


def epoch(value):
    try:
        result = float(value) if isinstance(value, (int, float)) and not isinstance(value, bool) \
            else datetime.fromisoformat(value).timestamp()
        return result if math.isfinite(result) else None
    except (TypeError, ValueError, OSError, OverflowError):
        return None


def file_digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def write_stop(root, parent, reason, *, actor, now):
    target = stop_path(root, parent)
    if not target.exists():
        atomic_json(target, {"actor": actor, "reason": reason, "at": now})


def stop_path(root, parent=None):
    if parent is None:
        return root / "NO_WAKE"
    if not key_part(parent):
        raise ValueError("親の PTY を確かめてください")
    # Windows では NO_WAKE と no_wake は同じ名前になる。全体の印と親別の置き場を分ける。
    return root / "no_wake_by_parent" / (parent + ".json")


def stale(root, now, seconds=180):
    state = read_json(root / "state.json")
    stamp = epoch(state.get("updated"))
    return state.get("stopped") is True or stamp is None or not -60 <= now - stamp <= seconds


def seat_conv(root, parent):
    if not key_part(parent):
        return None
    pair = read_json(root / "seats" / (parent + ".json"))
    return pair.get("conv") if pair.get("pty") == parent else None


class CheckedLogHandler(RotatingFileHandler):
    def handleError(self, record):
        raise


def record_log(root, event, *, checked=False, **fields):
    root.mkdir(parents=True, exist_ok=True)
    handler_type = CheckedLogHandler if checked else RotatingFileHandler
    handler = handler_type(root / "relay.log", maxBytes=8 * 1024 * 1024,
                           backupCount=3, encoding="utf-8", delay=True)
    try:
        handler.emit(logging.LogRecord("relay", logging.INFO, "", 0,
                     dumps({"at": time.time(), "event": event, **fields}), (), None))
    finally:
        handler.close()


@dataclass(frozen=True)
class Scope:
    mode: str
    source: str
    parents: tuple = ()

    def row(self, parent, conv=None):
        if not parent:
            return None
        rows = [p for p in self.parents if p["pty"] == parent]
        if len(rows) != 1:
            return None
        return rows[0] if conv is None or rows[0]["conv"] == conv else None

    def allows(self, parent, conv):
        return key_part(parent) and key_part(conv) and (
            self.mode == "all" or (self.mode == "parents" and self.row(parent, conv) is not None)
        )

    def reason(self, parent, conv):
        if self.mode != "parents":
            return self.source
        row = self.row(parent)
        return "会話 ID の不一致" if row and row["conv"] != conv else "有効な親の指定が無い"


def scope_at(root, now):
    path = root / "scope.json"
    if not path.exists():
        return Scope("observe", "設定ファイルが無い")
    raw = read_json(path)
    mode = raw.get("mode")
    if mode == "observe":
        return Scope(mode, "設定が記録だけ")
    if mode == "all":
        return Scope(mode, "設定ファイル")
    if mode != "parents" or not isinstance(raw.get("parents"), list):
        return Scope("observe", "設定ファイルを読めない")
    valid = []
    expired = False
    for row in raw["parents"]:
        if not isinstance(row, dict) or not key_part(row.get("pty")) or not key_part(row.get("conv")):
            continue
        until = epoch(row.get("until"))
        since = epoch(row.get("since")) if "since" in row else None
        if until is None or type(row.get("trial")) is not bool:
            continue
        if until <= now:
            expired = True
            continue
        valid.append({**row, "until": until, "since": since})
    if not valid:
        return Scope("observe", "範囲の期限切れ" if expired else "有効な親の指定が無い")
    return Scope(mode, "設定ファイル", tuple(valid))


@contextmanager
def connect(root=ROOT, *, readonly=False):
    path = root / "inbox.sqlite3"
    if readonly:
        db = sqlite3.connect(path.absolute().as_uri() + "?mode=ro", uri=True, timeout=0.2)
    else:
        path.parent.mkdir(parents=True, exist_ok=True)
        db = sqlite3.connect(path, timeout=2, isolation_level=None)
    db.row_factory = sqlite3.Row
    try:
        if not readonly:
            db.execute("PRAGMA foreign_keys=ON")
        yield db
    finally:
        db.close()


def initialize(db):
    if db.execute("PRAGMA journal_mode").fetchone()[0] != "wal":
        db.execute("PRAGMA journal_mode=WAL")
    db.executescript(SCHEMA)
    with transaction(db):
        run_columns = {row[1] for row in db.execute("PRAGMA table_info(runs)")}
        for name, kind in (("spec_digest", "TEXT"), ("source_spawn", "TEXT"),
                           ("baseline_known", "INTEGER NOT NULL DEFAULT 1")):
            if name not in run_columns:
                db.execute(f"ALTER TABLE runs ADD COLUMN {name} {kind}")
        marker_columns = {row[1] for row in db.execute("PRAGMA table_info(markers)")}
        for name, kind in (("spec_digest", "TEXT"), ("bound_at", "REAL")):
            if name not in marker_columns:
                db.execute(f"ALTER TABLE markers ADD COLUMN {name} {kind}")
        publish_reservation_index(db)


@contextmanager
def transaction(db):
    db.execute("BEGIN IMMEDIATE")
    try:
        yield
        db.execute("COMMIT")
    except BaseException:
        db.execute("ROLLBACK")
        raise


def one(db, sql, args=()):
    row = db.execute(sql, args).fetchone()
    return dict(row) if row is not None else None


def rows(db, sql, args=()):
    return [dict(row) for row in db.execute(sql, args)]


def run_key(run):
    return run["slug"], run["spawn"]


def event(db, number):
    return one(db, JOIN + " WHERE e.id=?", (number,))


def move(db, item, **values):
    assignments = ", ".join(key + "=?" for key in values)
    return db.execute(
        f"UPDATE events SET {assignments} WHERE id=? AND state=?",
        (*values.values(), item["id"], item["state"]),
    ).rowcount == 1


def add_event(db, run, kind, path, generation, state, now, **values):
    values = dict(zip(("slug", "spawn"), run_key(run))) | {
        "kind": kind, "path": str(path), "path_key": path_key(path) if path else "",
        "generation": generation, "state": state, "observed": now,
    } | values
    columns = ", ".join(values)
    marks = ", ".join("?" for _ in values)
    cursor = db.execute(f"INSERT OR IGNORE INTO events ({columns}) VALUES ({marks})", tuple(values.values()))
    return cursor.lastrowid if cursor.rowcount else None


def info(db, run, kind, now, note, *, root, path="", generation=1):
    number = add_event(db, run, kind, path, generation, "info", now, note=note, ready_at=now)
    if number is not None:
        record_log(root, "知らせ", id=number, slug=run["slug"], kind=kind)


def pending(db, where="1", args=()):
    return rows(db, JOIN + " WHERE r.registered=1 AND e.state IN ('ready','sending','woken',"
                f"'wake_failed','info') AND ({where}) ORDER BY e.ready_at, e.id", args)


RESERVATION_INDEX = "reservation-index.json"
RESERVATION_UNKNOWN = "取り次ぎの予約の有無を確認できません。箱を読める状態で preflight をやり直してください"
RESERVATION_FIX = "marker の予約名と spec を照らし、preflight をやり直してください"


def reservation_keys(root):
    index = read_json(root / RESERVATION_INDEX)
    keys = index.get("spec_keys")
    if index.get("version") == 1 and isinstance(keys, list) and all(isinstance(k, str) for k in keys):
        return set(keys)
    return None


def publish_reservation_index(db, extra=None):
    root = Path(db.execute("PRAGMA database_list").fetchone()[2]).parent
    before = reservation_keys(root)
    keys = {row[0] for row in db.execute("SELECT spec_key FROM markers")}
    keys.update(before or ())
    if extra is not None:
        keys.add(extra)
    if keys != before:
        # 箱に予約が入る前に索引へ足す。途中で失敗しても予約あり側に倒れる。
        atomic_json(root / RESERVATION_INDEX, {"version": 1, "spec_keys": sorted(keys)})


def marker_in_text(name, text):
    return re.search(r"(?<![\w.-])" + re.escape(name) + r"(?![\w.-])", text) is not None


def preflight_marker(root, spec, raw, now):
    spec_key = path_key(spec)
    try:
        (root / "inbox.sqlite3").stat()
    except FileNotFoundError:
        try:
            (root / RESERVATION_INDEX).stat()
        except FileNotFoundError:
            return None
        index = reservation_keys(root)
        return None if index is not None and spec_key not in index else RESERVATION_UNKNOWN

    try:
        with connect(root, readonly=True) as db:
            reservations = rows(db, "SELECT name, expires FROM markers WHERE spec_key=?", (spec_key,))
    except (OSError, sqlite3.Error):
        index = reservation_keys(root)
        return None if index is not None and spec_key not in index else RESERVATION_UNKNOWN

    text = raw.decode("utf-8-sig")
    active = [r for r in reservations if r["expires"] > now]
    if not active:
        return RESERVATION_FIX if any(marker_in_text(r["name"], text) for r in reservations) else None
    if len(active) != 1 or not marker_in_text(active[0]["name"], text):
        return RESERVATION_FIX
    digest = hashlib.sha256(raw).hexdigest()
    with connect(root) as db, transaction(db):
        current = rows(db, "SELECT * FROM markers WHERE spec_key=? AND expires>?", (spec_key, now))
        if len(current) != 1 or current[0]["name"] != active[0]["name"]:
            return RESERVATION_FIX
        marker = current[0]
        if marker["spec_digest"] not in (None, digest):
            return "予約済みの spec の本文が変わりました。新しい便の予約で preflight をやり直してください"
        if marker["spec_digest"] is None:
            db.execute("UPDATE markers SET spec_digest=?,bound_at=? WHERE dir_key=? AND slug=?",
                       (digest, now, marker["dir_key"], marker["slug"]))
    return None
