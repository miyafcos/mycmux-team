"""dispatch_ledger.py — session-dispatch 台帳の唯一の読み書き経路 (B1).

台帳 = `~/.claude/dispatch/ledger.jsonl` (append-only / 1行1オブジェクト)。

設計の要点:
- 追記は `_write_lines` に統一する。snake キーのみ・`json.dumps` 経由 (生バックスラッシュ
  混入の根絶)・`ensure_ascii=True` (cp932 環境での破損回避)。
- slug は `YYMMDD-<名前>` 形式必須。日付なし slug は別日に再利用され、旧 dispatch の
  tab_session_id へ close-tab / send を撃つ事故の温床になるため拒否する。
- 読み込みは **slug 後勝ちシャローマージを行わない**。dispatch の同一性は
  `(slug, tab_session_id)` で決まり、マージは同一 dispatch 内の行だけに閉じる。
  同じ (slug, spawn_ts) でも、再開などで異なる tab_session_id を名乗る行は別の dispatch に付く。
  tab_session_id の無い差分行は、spawn_ts を指定すればその (slug, spawn_ts) の最初の dispatch に、
  どちらも指定しなければ同じ slug の直近の行が属する dispatch に付く。
- 読み込みは camel/snake 両対応 (過去行の互換)。書き込みは snake のみ。
"""

from __future__ import annotations

import argparse
import errno
import hashlib
import json
import ntpath
import os
import posixpath
import re
import subprocess
import sys
import threading
import time
from contextlib import contextmanager, nullcontext
from dataclasses import dataclass, field
from datetime import datetime, timezone
from functools import partial
from math import ceil
from pathlib import Path, PureWindowsPath
from stat import S_ISDIR, S_ISREG
from typing import Any, Iterable, Iterator
from urllib.parse import unquote, urlsplit

DEFAULT_LEDGER = Path.home() / ".claude" / "dispatch" / "ledger.jsonl"
BACKUP_SUFFIX = ".bak-260813"
UNRECOVERABLE_NAME = "ledger.unrecoverable.jsonl"

# --- status 語彙 (現行台帳の実出現値 + guide 記載値を全数) ---------------------
STATUS_LOST = "lost"
STATUS_BLOCKED = "blocked"
STATUS_OPEN = "open"
STATUS_RUNNING = "running"
STATUS_DONE = "done"
STATUS_CLOSE_FAILED = "close_failed"
STATUS_CLOSED = "closed"
STATUS_DONE_VERIFIED_CLOSED = "done-verified-closed"
STATUS_ABANDONED = "abandoned"
STATUS_FALLBACK_INLINE = "fallback-inline"

#: 子ペインが生きていて作業中
ACTIVE_STATUSES = frozenset({STATUS_OPEN, STATUS_RUNNING, STATUS_BLOCKED})
#: 子の完了自己申告のみ (ペインはまだ生きている → 触ってよいが検収は親の義務)
DONE_STATUSES = frozenset({STATUS_DONE, STATUS_CLOSE_FAILED})
#: ペインが既に無い / 二度と操作してはいけない集合 (fail-closed 判定の基準)
CLOSED_STATUSES = frozenset(
    {
        STATUS_CLOSED,
        STATUS_DONE_VERIFIED_CLOSED,
        STATUS_ABANDONED,
        STATUS_FALLBACK_INLINE,
    }
)
INACTIVE_STATUSES = frozenset(CLOSED_STATUSES | {STATUS_LOST})
KNOWN_STATUSES = frozenset(ACTIVE_STATUSES | DONE_STATUSES | INACTIVE_STATUSES)

# These seats receive the person's rulings directly, rather than acting as children.
MOTHERSHIP_KINDS = frozenset({"bokan"})

SLUG_RE = re.compile(r"^\d{6}-[A-Za-z0-9][A-Za-z0-9._-]*$")
_DATED_PREFIX_RE = re.compile(r"^\d{6}-")
_CAMEL_RE = re.compile(r"(?<=[a-z0-9])([A-Z])")
_GOAL_ID_RE = re.compile(r"[A-Za-z0-9_.:-]{3,200}")
_SESSION_ID_RE = re.compile(r"[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}")


def is_closed(status: str | None) -> bool:
    """クローズ済み集合の判定 (未知 status は「閉じていない」= 触ってはいけない側)。"""
    return bool(status) and str(status) in CLOSED_STATUSES


def is_mothership_session(records: Iterable[dict[str, Any]], pane_session_id: str) -> bool:
    """Use the last non-empty string kind naming this exact pane session id."""
    if not pane_session_id:
        return False
    latest_kind = None
    for record in records:
        if pane_session_id in (record.get("tab_session_id"), record.get("tabSessionId")):
            value = record.get("kind")
            if isinstance(value, str) and value:
                latest_kind = value
    return latest_kind in MOTHERSHIP_KINDS


# --- キー正規化 ---------------------------------------------------------------


def snake_key(key: str) -> str:
    """camelCase なキー名を snake_case へ (既に snake ならそのまま)."""
    return _CAMEL_RE.sub(lambda m: "_" + m.group(1).lower(), key).lower()


def normalize_record(record: dict[str, Any]) -> dict[str, Any]:
    """1レコードのキーを snake へ正規化する (値は触らない)。

    同じ意味のキーが camel/snake 両方あるときは snake 側を優先する。
    """
    normalized: dict[str, Any] = {}
    for key, value in record.items():
        if not isinstance(key, str):
            continue
        target = snake_key(key)
        if target in normalized and key != target:
            continue
        normalized[target] = value
    return normalized


def normalize_spawn_record(record: dict[str, Any]) -> dict[str, Any]:
    """Normalize a new spawn row, rejecting conflicting aliases before writing."""
    normalized: dict[str, Any] = {}
    for key, value in record.items():
        if not isinstance(key, str):
            continue
        target = snake_key(key)
        if target in normalized and normalized[target] != value:
            raise ValueError(f"conflicting aliases for {target}")
        normalized[target] = value
    # Only new append rows receive the semantic mapping; historical reads do not.
    if "session_id" in normalized:
        session_id = normalized["session_id"]
        if "tab_session_id" in normalized and normalized["tab_session_id"] != session_id:
            raise ValueError("conflicting aliases for tab_session_id")
        normalized["tab_session_id"] = session_id
    return normalized


# --- 読み込み -----------------------------------------------------------------


@dataclass
class Dispatch:
    """1 dispatch = 1 ペイン起動。行はこの単位でのみマージされる。"""

    slug: str
    spawn_ts: str
    tab_session_id: str | None
    data: dict[str, Any] = field(default_factory=dict)
    rows: list[dict[str, Any]] = field(default_factory=list)

    @property
    def status(self) -> str:
        return str(self.data.get("status") or "")

    @property
    def closed(self) -> bool:
        return is_closed(self.status)

    @property
    def dispatch_id(self) -> str:
        return f"{self.slug}@{self.spawn_ts}"

    def get(self, key: str, default: Any = None) -> Any:
        return self.data.get(key, default)


#: close-tab の結果が分からない (送る前に記す・送ったあとの時間切れ) タブを便に記す欄。空にすると解ける。
#: 便の status とは切り離して数える (SK-r3-03): lost や、不在を確かめない別の道の closed では消えない
CLOSE_UNKNOWN_FIELD = "close_unknown_tab"


@dataclass
class LoadResult:
    dispatches: list[Dispatch] = field(default_factory=list)
    orphan_rows: list[dict[str, Any]] = field(default_factory=list)
    unparsable_lines: list[int] = field(default_factory=list)
    uncertain_role_tabs: set[str] = field(default_factory=set)
    content_sha256: str | None = None
    #: 閉鎖要求の結果が分からないタブ → その印を記した便 (物理の行の順に解いた結果)
    pending_close: dict[str, Dispatch] = field(default_factory=dict)


def _iter_raw_lines(path: Path) -> Iterable[tuple[int, str]]:
    if not path.is_file():
        return []
    text = path.read_text(encoding="utf-8-sig", errors="replace")
    return [(i, line) for i, line in enumerate(text.splitlines(), 1) if line.strip()]


def _row_identity(record: dict[str, Any]) -> tuple[str | None, str | None]:
    tab_session_id = record.get("tab_session_id")
    tab_session_id = tab_session_id if isinstance(tab_session_id, str) and tab_session_id else None
    spawn_ts = record.get("spawn_ts")
    spawn_ts = spawn_ts if isinstance(spawn_ts, str) and spawn_ts else None
    return tab_session_id, spawn_ts


class _Replay:
    """台帳の行を便へ付ける唯一の決まり。load_result・役割の判定・更新の条件が同じ決まりを使う。"""

    def __init__(self, retained_fields: frozenset[str] | None = None) -> None:
        self.result = LoadResult()
        self.retained_fields = retained_fields
        self.by_tab: dict[tuple[str, str], Dispatch] = {}
        self.by_spawn: dict[tuple[str, str], Dispatch] = {}
        self.latest_for_slug: dict[str, Dispatch] = {}
        self.pending_close = self.result.pending_close
        # 便ごとの、既に決まっている最後の役割 (kind)。タブが初めて確定した行へ引き継ぐ (SK-r3-01)
        self._run_role: dict[int, str] = {}
        #: 直近の add が「この行の役割」として数える kind (無ければ None)
        self.row_role: str | None = None

    def locate(self, record: dict[str, Any]) -> Dispatch | None:
        """この行が付く既存の便 (無ければ None)。何も変えない。"""
        slug = record["slug"]
        tab_session_id, spawn_ts = _row_identity(record)
        target: Dispatch | None = None
        if tab_session_id is not None:
            target = self.by_tab.get((slug, tab_session_id))
        if target is None and spawn_ts is not None:
            same_spawn = self.by_spawn.get((slug, spawn_ts))
            if same_spawn is not None and (
                tab_session_id is None or same_spawn.tab_session_id is None
            ):
                target = same_spawn
        # identity を何も名乗らない差分行 (status 更新等) だけが直近 dispatch へ付く。
        # tab_session_id / spawn_ts を名乗って不一致なら、それは別 dispatch。
        if target is None and tab_session_id is None and spawn_ts is None:
            target = self.latest_for_slug.get(slug)
        return target

    def add(self, record: dict[str, Any]) -> Dispatch:
        slug = record["slug"]
        tab_session_id, spawn_ts = _row_identity(record)
        row_ts = str(record.get("ts") or record.get("dispatched_at") or "")
        target = self.locate(record)
        first_confirmation = False
        if target is None:
            target = Dispatch(
                slug=slug,
                spawn_ts=spawn_ts or row_ts,
                tab_session_id=tab_session_id,
            )
            self.result.dispatches.append(target)
            self.by_spawn.setdefault((slug, target.spawn_ts), target)
            if tab_session_id is not None:
                self.by_tab[(slug, tab_session_id)] = target
        elif tab_session_id is not None and target.tab_session_id is None:
            # 後から spawn 応答が追記された (identity の初回確定)
            target.tab_session_id = tab_session_id
            self.by_tab[(slug, tab_session_id)] = target
            first_confirmation = True

        own_kind = record.get("kind")
        own_kind = own_kind if isinstance(own_kind, str) and own_kind else None
        earlier = self._run_role.get(id(target))
        # 行が自分で役割を名乗ればそれが最後。名乗らない行でも、タブが初めて確定した行は、その便で
        # 既に決まっている最後の役割を引き継ぐ (タブ未定のあいだの役割の行は、どのタブにも付いていなかった)
        self.row_role = own_kind or (earlier if first_confirmation else None)
        if own_kind is not None:
            self._run_role[id(target)] = own_kind

        if CLOSE_UNKNOWN_FIELD in record:
            marked = record[CLOSE_UNKNOWN_FIELD]
            if isinstance(marked, str) and marked:
                self.pending_close[marked] = target
            else:
                # 親の明示の解除、または一覧からの不在を確かめた closed の行。この便が持つ印と、この便のタブの印を解く
                for tab in [t for t, holder in self.pending_close.items()
                            if holder is target or t == target.tab_session_id]:
                    del self.pending_close[tab]

        if self.retained_fields is None:
            target.rows.append(record)
            target.data.update(record)
        else:
            # 常駐は行の履歴を保持しない。役割の照合に要る最後の有効な kind だけを残す。
            if own_kind:
                target.rows[:] = [{"kind": own_kind}]
            target.data.update({key: record[key] for key in self.retained_fields & record.keys()})
        # spawn_ts は最初の行の ts で固定する (差分行の ts で上書きしない)
        target.data["spawn_ts"] = target.spawn_ts
        self.latest_for_slug[slug] = target
        return target


def _replay_record(
    replay: _Replay, record: dict[str, Any],
    trace: list[tuple[dict[str, Any], str | None, str | None]] | None = None,
) -> None:
    """正規化済みの 1 行を便へ付ける。trace には (行, その行を付けた時点の便のタブ ID, その行の役割) を入れる。"""
    slug = record.get("slug")
    if not isinstance(slug, str) or not slug:
        tab, _ = _row_identity(record)
        if tab:
            replay.result.uncertain_role_tabs.add(tab)
        if replay.retained_fields is None:
            replay.result.orphan_rows.append(record)
        if trace is not None:
            kind = record.get("kind")
            trace.append((record, tab, kind if isinstance(kind, str) and kind else None))
        return
    target = replay.add(record)
    if trace is not None:
        trace.append((record, target.tab_session_id, replay.row_role))


def _replay_lines(
    raw_lines: Iterable[tuple[int, str]],
    trace: list[tuple[dict[str, Any], str | None, str | None]] | None = None,
    *, retained_fields: frozenset[str] | None = None,
) -> _Replay:
    """行を物理の順に便へ付ける。trace には (正規化した行, その行を付けた時点の便のタブ ID, その行の役割) を順に入れる。"""
    replay = _Replay(retained_fields)
    result = replay.result
    for lineno, raw in raw_lines:
        try:
            record = json.loads(raw)
        except (json.JSONDecodeError, TypeError):
            result.unparsable_lines.append(lineno)
            continue
        if not isinstance(record, dict):
            result.unparsable_lines.append(lineno)
            continue
        _replay_record(replay, normalize_record(record), trace)
    return replay


def role_rows_from_records(records: Iterable[dict[str, Any]]) -> list[dict[str, Any]]:
    """役割 (kind) の判定に使う行を、書かれた順のまま (便ごとにまとめずに) 返す。

    タブ ID を省いた更新の行 (--spawn-ts と --set kind=bokan だけ) は、台帳の読み手と同じ決まりで
    付く便と、その時点のタブへ解いてから並べる。タブが初めて確定した行は、その便で既に決まっている
    最後の役割を引き継ぐ (SK-r2-01・SK-r3-01)。close・ガード・子の席のフックが同じ判定を使う。
    """
    replay = _Replay()
    trace: list[tuple[dict[str, Any], str | None, str | None]] = []
    for record in records:
        if isinstance(record, dict):
            _replay_record(replay, normalize_record(record), trace)
    return [{"tab_session_id": tab, "kind": role} for _, tab, role in trace if tab and role]


def ledger_role_rows(path: Path | str) -> list[dict[str, Any]]:
    """台帳のファイルから、役割の判定に使う行を返す (台帳が無ければ空)。"""
    records = []
    for _, raw in _iter_raw_lines(Path(path)):
        try:
            record = json.loads(raw)
        except (json.JSONDecodeError, TypeError):
            continue
        if isinstance(record, dict):
            records.append(record)
    return role_rows_from_records(records)


def role_conflict_tabs(dispatches: Iterable[Dispatch]) -> set[str]:
    """同じタブを持つ「閉じていない便」が 2 つ以上あり、役割が食い違うタブの集合 (SK-r4-03)。

    食い違いとは、母艦の役割 (bokan) の便と、そうでない便 (役割が無い便を含む) が同じタブを持つこと。
    どちらの席なのか決められないので、ガードは子として扱わず (自動の入力 0・人へ回す)、
    子の席のフックも止めない。役割の解き方 (`role_rows_from_records`) は変えない。
    便の役割は、その便の行で最後に名乗られた空でない kind。閉じていない = status が INACTIVE_STATUSES の外。
    """
    by_tab: dict[str, list[Dispatch]] = {}
    for run in dispatches:
        if run.tab_session_id and run.status not in INACTIVE_STATUSES:
            by_tab.setdefault(run.tab_session_id, []).append(run)
    conflicted: set[str] = set()
    for tab, runs in by_tab.items():
        if len(runs) < 2:
            continue
        mothership = []
        for run in runs:
            role = None
            for row in run.rows:
                kind = row.get("kind")
                if isinstance(kind, str) and kind:
                    role = kind
            mothership.append(role in MOTHERSHIP_KINDS)
        if any(mothership) and not all(mothership):
            conflicted.add(tab)
    return conflicted


def mothership_runs_on_tab(dispatches: Iterable[Dispatch], tab_session_id: str) -> list[str]:
    """このタブを持ち、その便の最後に名乗られた役割が母艦 (bokan) の便の slug (閉じた便も含む・昇順)。

    便の役割は、その便の行で最後に名乗られた空でない kind (`role_conflict_tabs` と同じ決まり)。
    タブ単位の最後の役割 (`is_mothership_session`) は、同じタブの別の便の行が後に来ると母艦の便を隠すので、
    close の保護は便ごとの役割でも判定する。
    """
    found: set[str] = set()
    for run in dispatches:
        if run.tab_session_id != tab_session_id:
            continue
        role = None
        for row in run.rows:
            kind = row.get("kind")
            if isinstance(kind, str) and kind:
                role = kind
        if role in MOTHERSHIP_KINDS:
            found.add(run.slug)
    return sorted(found)


def role_conflict_tabs_from_records(records: Iterable[dict[str, Any]]) -> set[str]:
    """生の行 (台帳の物理の順) から `role_conflict_tabs` を求める。子の席のフックが使う。"""
    replay = _Replay()
    for record in records:
        if isinstance(record, dict):
            _replay_record(replay, normalize_record(record))
    return role_conflict_tabs(replay.result.dispatches)


def load_result(path: Path | str = DEFAULT_LEDGER) -> LoadResult:
    """台帳を dispatch 単位で読む (後勝ちシャローマージなし)."""
    return _replay_lines(_iter_raw_lines(Path(path))).result


_RELAY_FIELDS = frozenset((
    "dir", "cwd", "ts", "status", "kind", "parent_session_id", "parent_claude_session_id",
    "done_file", "done_path", "done_marker", "relay_watch", "relay_spec", "relay_spec_digest",
    "relay_watch_globs", "relay_baseline", "relay_wake", "relay_returned",
))


def load_relay_snapshot(path: Path) -> LoadResult:
    """台帳の現物を行ごとに解き、常駐で使う欄だけを保持する。"""
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        def lines():
            for number, raw in enumerate(stream, 1):
                digest.update(raw)
                line = raw.decode("utf-8-sig" if number == 1 else "utf-8")
                if line.strip():
                    yield number, line

        result = _replay_lines(lines(), retained_fields=_RELAY_FIELDS).result
    result.content_sha256 = digest.hexdigest()
    return result


def load_dispatches(path: Path | str = DEFAULT_LEDGER) -> list[Dispatch]:
    return load_result(path).dispatches


def find_dispatches(
    dispatches: Iterable[Dispatch], slug: str, spawn_ts: str | None = None
) -> list[Dispatch]:
    found = [d for d in dispatches if d.slug == slug]
    if spawn_ts:
        found = [d for d in found if d.spawn_ts == spawn_ts]
    return found


# --- 書き込み -----------------------------------------------------------------


def local_timestamp() -> str:
    return datetime.now().isoformat(timespec="seconds")


def validate_slug(slug: str) -> str:
    if not isinstance(slug, str) or not SLUG_RE.match(slug):
        raise ValueError(
            f"slug は YYMMDD-<名前> 形式 (ASCII) が必須です: {slug!r} "
            "— 日付なし slug は別日に再利用され誤爆の原因になります"
        )
    return slug


def validate_status(status: str | None) -> str | None:
    if status is None:
        return None
    if status not in KNOWN_STATUSES:
        raise ValueError(
            f"未知の status: {status!r} (既知: {', '.join(sorted(KNOWN_STATUSES))}) "
            "— 語彙を増やすときは dispatch_ledger.py の定数を先に更新すること"
        )
    return status


def _encode_lines(records: Iterable[dict[str, Any]]) -> bytes:
    return "".join(json.dumps(record, ensure_ascii=True) + "\n" for record in records).encode("ascii")


def _write_lines(
    path: Path, records: Iterable[dict[str, Any]], *, separate_last_line: bool = False,
) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    body = _encode_lines(records)
    with path.open("a+b" if separate_last_line else "ab") as stream:
        if separate_last_line and stream.tell():
            stream.seek(-1, os.SEEK_END)
            if stream.read(1) != b"\n":
                body = b"\n" + body
        stream.write(body)


def _write_line(path: Path, record: dict[str, Any]) -> None:
    # 末尾に改行の無い台帳でも、新しい行は前の行に直結させず、別の行にする (SK-r3-05)
    _write_lines(path, (record,), separate_last_line=True)


def append_record(
    path: Path | str, record: dict[str, Any], *, ledger_ts: str | None = None
) -> dict[str, Any]:
    """spawn 直後の新規 dispatch 行を追記する。"""
    normalized = normalize_spawn_record(record)
    validate_slug(str(normalized.get("slug", "")))
    validate_status(normalized.get("status"))
    normalized.setdefault("ts", ledger_ts or local_timestamp())
    parent_tab_id = os.environ.get("MYCMUX_TAB_ID")
    parent_session_id = os.environ.get("MYCMUX_PANE_SESSION_ID")
    if (
        any(key in normalized for key in ("tab_id", "tab_session_id", "session_id"))
        and parent_tab_id
        and parent_tab_id != normalized.get("tab_id")
        and (not parent_session_id or parent_session_id != normalized.get("tab_session_id"))
        and "parent_tab_id" not in normalized
    ):
        normalized["parent_tab_id"] = parent_tab_id
        if parent_session_id and "parent_session_id" not in normalized:
            normalized["parent_session_id"] = parent_session_id
    with _append_lock(Path(path)):
        tab = normalized.get("tab_session_id")
        if isinstance(tab, str) and tab:
            _refuse_if_tab_ownership_changes(Path(path), normalized, tab)
        _write_line(Path(path), normalized)
    return normalized


def resolve_run_key(
    path: Path | str,
    slug: str,
    spawn_ts: str | None = None,
    tab_session_id: str | None = None,
    *,
    dispatches: Iterable[Dispatch] | None = None,
) -> tuple[str | None, list[str] | None]:
    """差分行がどの便に付くかを解いて返す.

    戻り値は (使うべき spawn_ts, 候補一覧)。候補一覧が None 以外なら、
    名乗ったキーはどの便にも当たらない。

    load_result は slug + spawn_ts の完全一致で便を探し、外れたら警告なしに
    新しい便を作る。2026-09-09 に 10 秒ずれた spawn_ts で closed を書いて
    実害が出た (本物の便は open のまま監視に lost にされ、幽霊の便だけが
    closed になった)。台帳全体では 286 便中 27 便が tab_session_id を持たない。
    """
    if dispatches is None:
        try:
            dispatches = load_dispatches(path)
        except (OSError, ValueError):
            return spawn_ts, None
    runs = find_dispatches(dispatches, slug)
    if not runs:
        return spawn_ts, None
    if tab_session_id:
        matched = [d for d in runs if d.tab_session_id == tab_session_id]
        if matched:
            # tab session id は一意なので、ずれた spawn_ts よりこちらを信じる
            return matched[-1].spawn_ts, None
    if spawn_ts and not any(d.spawn_ts == spawn_ts for d in runs):
        return None, [d.spawn_ts for d in runs]
    return spawn_ts, None


class LedgerStateChanged(ValueError):
    """The run is no longer in the state an automatic writer observed; nothing was written."""


def update_record(
    path: Path | str,
    *,
    slug: str,
    spawn_ts: str | None = None,
    tab_session_id: str | None = None,
    status: str | None = None,
    ledger_ts: str | None = None,
    expect_status: str | None = None,
    **fields: Any,
) -> dict[str, Any]:
    """既存 dispatch への差分行を追記する (slug + spawn_ts で対象を特定).

    expect_status は、監視やガードのような自動の書き手が「読んだ時の状態が今も同じなら」書くための
    条件。鍵を取ったあとに、この行が付く便の今の status と比べ、違えば LedgerStateChanged で何も書かない
    (読んだあとに親が closed を確定させた便へ lost などを重ねない)。手で状態を変える update は渡さない。
    """
    validate_slug(slug)
    validate_status(status)
    # 差分行がどの便に付くかの判断から追記までを、close / reconcile / bind と同じ鍵の中で行う
    with _append_lock(Path(path)):
        if spawn_ts or tab_session_id:
            resolved, candidates = resolve_run_key(path, slug, spawn_ts, tab_session_id)
            if candidates is not None:
                raise ValueError(
                    "spawn_ts " + str(spawn_ts) + " matches no run of " + slug
                    + "; known runs: " + ", ".join(candidates)
                )
            spawn_ts = resolved
        record: dict[str, Any] = {"ts": ledger_ts or local_timestamp(), "slug": slug}
        if spawn_ts:
            record["spawn_ts"] = spawn_ts
        if tab_session_id:
            record["tab_session_id"] = tab_session_id
        if status is not None:
            record["status"] = status
        record.update(normalize_record(fields))
        # --set の鍵は大文字・camelCase でも snake に直って行に入る。検査は引数ではなく書く行の値に掛ける
        # (SK-r4-02)
        validate_status(record.get("status"))
        if expect_status is not None:
            target = _replay_lines(_iter_raw_lines(Path(path))).locate(record)
            current = target.status if target is not None else None
            if current != expect_status:
                raise LedgerStateChanged(
                    f"{slug} is now {current!r}, not {expect_status!r} as it was when read; not writing"
                )
        row_tab = record.get("tab_session_id")
        if row_tab:
            # この行でタブの持ち主が新しく付く・変わるなら、閉鎖要求の結果が分からないタブを渡さない (SK-r3-04)。
            # 照らすのは引数ではなく書く行の値 (--set tabSessionId=T で書く行も同じ・SK-r4-02)
            _refuse_if_tab_ownership_changes(Path(path), record, row_tab)
        _write_line(Path(path), record)
    return record


# --- bind ---------------------------------------------------------------------


def resolve_agent_cli() -> Path | None:
    import os
    import sys
    explicit = os.environ.get("MYCMUX_AGENT_CLI")
    candidates = [lambda: Path(explicit).expanduser()] if explicit else []
    candidates.append(lambda: Path.home() / ".mycmux" / "bin" / "mycmux_agent_cli.py")
    try:
        parents = list(Path(__file__).resolve().parents)
    except (OSError, RuntimeError):
        parents = []
    candidates.extend(lambda parent=parent: parent / "scripts" / "mycmux_agent_cli.py" for parent in parents)
    for locate in candidates:
        try:
            candidate = locate()
            if candidate.is_file():
                return candidate
        except (OSError, RuntimeError, ValueError):
            continue  # a path that cannot be expanded or checked is not a candidate
    return None


_MYCMUX_CLI = resolve_agent_cli()
_MYCMUX_TIMEOUT = 45
_BIND_LOCK_TIMEOUT = 10
# close-tab を撃つ間は台帳の鍵を持つ。待つ側 (append・update) が鍵の待ち (上の 10 秒) より先に
# 諦めないよう、その待ちより短くする
_CLOSE_TAB_TIMEOUT = 8
_METADATA_LINE_LIMIT = 1024 * 1024
_CLAUDE_DISCARD_LIMIT = 4 * _METADATA_LINE_LIMIT
_INFERENCE_MIN_AGE_SECONDS = 60
_CONVERSATION_ID_FIELDS = (
    "agent_session_id", "claude_session_id", "codex_session_id", "conversation_id",
    "codex_conversation_id", "codex_thread", "thread_id", "codex_session", "thread",
)
_RESUME_ID_FIELDS = ("resumed_thread", "resumed_conversation", "resume_of", "resumed_from")


class _InferenceTooEarly(ValueError):
    """The caller must retry after the session has had time to start."""


def _session_uuid(value: Any) -> str | None:
    if isinstance(value, str) and _SESSION_ID_RE.fullmatch(value):
        return value.lower()
    return None


class _MycmuxTimeout(ValueError):
    """A mycmux CLI call ran out of time. For a request already sent, the result is unknown."""


def _mycmux_json(
    source: str, *command: str, fixture: str | None = None, timeout: float | None = None,
    hidden: bool = False,
) -> Any:
    timeout = timeout or _MYCMUX_TIMEOUT
    if not fixture and _MYCMUX_CLI is None:
        raise ValueError("mycmux agent CLI not found. Install the bundled CLI first.")
    try:
        if fixture:
            output = Path(fixture).read_text(encoding="utf-8-sig")
        else:
            result = subprocess.run(
                [sys.executable, "-B", "-X", "utf8", str(_MYCMUX_CLI), *command],
                check=True, capture_output=True, encoding="utf-8", timeout=timeout,
                **({"creationflags": getattr(subprocess, "CREATE_NO_WINDOW", 0)} if hidden else {}),
            )
            output = result.stdout
        return json.loads(output)
    except (subprocess.TimeoutExpired, subprocess.CalledProcessError) as exc:
        if isinstance(exc, subprocess.TimeoutExpired):
            message = f"{source} timed out after {timeout} seconds"
        else:
            message = f"{source} failed with exit code {exc.returncode}"
        stderr = exc.stderr.decode("utf-8", errors="replace") if isinstance(exc.stderr, bytes) else exc.stderr
        if stderr and (tail := stderr.strip()[-300:]):
            message += f": {tail}"
        raise (_MycmuxTimeout if isinstance(exc, subprocess.TimeoutExpired) else ValueError)(message) from exc
    except OSError as exc:
        raise ValueError(f"could not read {source} ({type(exc).__name__})") from exc
    except (ValueError, RecursionError) as exc:
        raise ValueError(f"{source} returned invalid JSON") from exc


def _mycmux_tabs(*, use_bind_fixture: bool = True, timeout: float | None = None) -> tuple[list[dict[str, Any]], str]:
    fixture = os.environ.get("DISPATCH_BIND_PANES_JSON") if use_bind_fixture else None
    source = f"mycmux panes ({fixture or _MYCMUX_CLI})"
    kwargs = {"timeout": timeout, "hidden": True} if timeout is not None else {}
    response = _mycmux_json(source, "panes", "--all", fixture=fixture, **kwargs)
    panes = response.get("panes") if isinstance(response, dict) else None
    if not isinstance(panes, list):
        raise ValueError(f"{source} returned no pane list")

    tabs = []
    for pane in panes:
        pane_tabs = pane.get("tabs") if isinstance(pane, dict) else None
        if not isinstance(pane_tabs, list) or not all(isinstance(tab, dict) for tab in pane_tabs):
            raise ValueError(f"{source} returned an invalid tab list")
        tabs.extend(pane_tabs)
    return tabs, source


def _agent_kind(value: Any) -> str | None:
    if isinstance(value, str) and value.lower() in {"codex", "claude"}:
        return value.lower()
    return None


# Words a row may use to name the child's CLI. Role words in `kind` (bokan) and
# shells that launch something else are not evidence.
_CHILD_KINDS = {
    "claude": "claude", "claude-codex": "claude-codex", "claude-codex-native": "claude-codex",
    "codex": "codex", "grok": "grok", "agy": "agy", "antigravity": "agy", "gemini": "agy",
    "hermes": "hermes", "omp": "omp", "cursor": "cursor", "cursor-agent": "cursor",
}
#: Children whose conversation log is a Claude Code transcript.
CLAUDE_CHILD_KINDS = ("claude", "claude-codex")


def child_kind(dispatch: Dispatch) -> str | None:
    """The child's CLI as the row names it, or None when it does not (old rows)."""
    launch = dispatch.get("launch_spec")
    if isinstance(launch, dict):
        launch = normalize_record(launch)
        launch_kinds = (launch.get("kind"), launch.get("agent_kind"), launch.get("target"))
    else:
        launch_kinds = (launch,)
    for value in (dispatch.get("kind"), *launch_kinds, dispatch.get("target")):
        words = value.split(maxsplit=1) if isinstance(value, str) else []
        if words and (kind := _CHILD_KINDS.get(words[0].lower())):
            return kind
    return None


def _dispatch_agent_kind(dispatch: Dispatch, pane_kinds: dict[str, set[str]]) -> str | None:
    kinds = pane_kinds.get(dispatch.tab_session_id or "")
    if kinds:
        return next(iter(kinds)) if len(kinds) == 1 else None

    launch = dispatch.get("launch_spec")
    if isinstance(launch, dict):
        launch = normalize_record(launch)
        launch_kinds = (launch.get("kind"), launch.get("agent_kind"), launch.get("target"))
    else:
        launch_kinds = (launch,)
    target = dispatch.get("target")
    target_words = target.split(maxsplit=1) if isinstance(target, str) else []
    target_kind = target_words[0] if target_words else None
    for value in (dispatch.get("kind"), *launch_kinds, target_kind):
        if kind := _agent_kind(value):
            return kind
    return None


def _first_json_record(path: Path) -> dict[str, Any] | None:
    """Return None for an oversized line and an empty record for invalid JSON."""
    try:
        with path.open("rb") as stream:
            line = stream.readline(_METADATA_LINE_LIMIT + 1)
        if len(line) > _METADATA_LINE_LIMIT:
            return None
        record = json.loads(line)
    except (OSError, ValueError, RecursionError):
        return {}
    return record if isinstance(record, dict) else {}


def _epoch(value: Any) -> float | None:
    if isinstance(value, str):
        if value.endswith("Z"):
            value = value[:-1] + "+00:00"
        try:
            return datetime.fromisoformat(value).timestamp()
        except (OSError, ValueError, OverflowError):
            pass
    return None


def _session_window(spawn_ts: str, kind: str) -> tuple[float, float] | None:
    spawn_time = _epoch(spawn_ts)
    if spawn_time is None:
        return None
    lookback = 60 if kind == "claude" else 10
    return spawn_time - lookback, spawn_time + 300


def _windows_cwd(value: str) -> str | None:
    spelling = value.replace("/", "\\")
    ordinary = spelling
    extended = spelling.startswith("\\\\?\\")
    if spelling[:8].lower() == "\\\\?\\unc\\":
        ordinary = "\\\\" + spelling[8:]
    elif extended:
        ordinary = spelling[4:]
    drive, tail = ntpath.splitdrive(ordinary)
    drive_path = re.fullmatch(r"[A-Za-z]:", drive) and tail.startswith("\\")
    unc_path = re.fullmatch(r"\\\\[^\\]+\\[^\\]+", drive) and not drive.startswith("\\\\.\\")
    if not (drive_path or unc_path):
        return None
    if extended:
        # Only remove an extended prefix for comparison if ordinary Windows
        # parsing would preserve every component's meaning.
        parts = (ordinary[2:] if unc_path else tail[1:]).split("\\")
        device = r"(?i)(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³])(?:\.|$)"
        if value != spelling or "\\\\" in ordinary[2:] or any(
            part.endswith((".", " ")) or re.match(device, part)
            or re.search(r'[\x00-\x1f<>:"|?*]', part) for part in parts
        ):
            return value
    return ntpath.normpath(ordinary)


def _cwd_spelling(value: str) -> str:
    return _windows_cwd(value) or posixpath.normpath(value)


def _windows_directory_id(spelling: str) -> tuple[int, int] | None:
    try:
        # A pathlib constructor can normalize components before Windows
        # receives the extended path. Query that spelling verbatim.
        info = os.stat(spelling)
    except (OSError, ValueError):
        return None
    if S_ISDIR(info.st_mode) and info.st_ino:
        return (info.st_dev, info.st_ino)
    return None


def _same_cwd(left: Any, right: Any) -> bool:
    if not isinstance(left, str) or not left or not isinstance(right, str) or not right:
        return False
    first, second = _windows_cwd(left), _windows_cwd(right)
    if first is None and second is None:
        return posixpath.normpath(left) == posixpath.normpath(right)
    if first is None or second is None:
        return False
    first_id, second_id = _windows_directory_id(left), _windows_directory_id(right)
    if first_id is not None and second_id is not None:
        return first_id == second_id
    # The fallback must not rewrite separators in literal extended paths.
    return first.lower() == second.lower()


def _claude_project_folders(root: Path, cwd: str) -> list[Path]:
    spellings = [cwd, _cwd_spelling(cwd)]
    try:
        resolved = Path(cwd).resolve(strict=True)
    except (OSError, ValueError, RuntimeError):
        pass
    else:
        spellings.append(_cwd_spelling(str(resolved)))
    return list(dict.fromkeys(root / re.sub(r"[^A-Za-z0-9]", "-", path) for path in spellings))


def _codex_metadata(head: dict[str, Any], cwd: str) -> tuple[str | None, float | None]:
    payload = head.get("payload")
    if head.get("type") != "session_meta" or not isinstance(payload, dict):
        return None, None
    if payload.get("originator") == "mycmux":
        return None, None
    if payload.get("source") != "cli" or not _same_cwd(payload.get("cwd"), cwd):
        return None, None
    timestamp = payload.get("timestamp") or head.get("timestamp")
    return _session_uuid(payload.get("id")), _epoch(timestamp)


def _file_creation_time(info: os.stat_result) -> float | None:
    created = getattr(info, "st_birthtime", None)
    if created is not None:
        return created
    return info.st_ctime if os.name == "nt" else None


def _rollout_created_in_window(path: Path, lower: float, upper: float) -> bool | None:
    try:
        info = path.stat()
    except OSError:
        return None
    if not S_ISREG(info.st_mode):
        return False
    created = _file_creation_time(info)
    return None if created is None else lower <= created <= upper


def _claude_metadata(path: Path) -> tuple[str | None, float | None]:
    sid = _session_uuid(path.stem)
    if sid is not None:
        try:
            info = path.stat()
        except OSError:
            return None, None
        if S_ISREG(info.st_mode):
            created = _file_creation_time(info)
            if created is None:
                raise ValueError(f"Claude transcript discovery requires st_birthtime in {path.parent}")
            return sid, created
    return None, None


def _claude_transcript_cwd(path: Path, sid: str) -> str | None:
    # Queue and prompt metadata can precede the first record carrying a cwd.
    # Use only bounded evidence for this transcript's own session.
    cwd = None
    remaining = _CLAUDE_DISCARD_LIMIT
    try:
        with path.open("rb") as stream:
            for _ in range(32):
                read_limit = min(_METADATA_LINE_LIMIT + 1, remaining)
                if read_limit == 0:
                    return None
                line = stream.readline(read_limit)
                if not line:
                    break
                if len(line) >= read_limit and not line.endswith(b"\n") and read_limit <= _METADATA_LINE_LIMIT:
                    return None
                if len(line) > _METADATA_LINE_LIMIT:
                    remaining -= len(line)
                    while not line.endswith(b"\n"):
                        if remaining <= 0:
                            return None
                        line = stream.readline(min(64 * 1024, remaining))
                        if not line:
                            return None
                        remaining -= len(line)
                    if remaining < 0:
                        return None
                    continue
                try:
                    record = json.loads(line)
                except (ValueError, RecursionError):
                    continue
                if (not isinstance(record, dict) or record.get("isSidechain") is True
                        or _session_uuid(record.get("sessionId")) != sid):
                    continue
                evidence = record.get("cwd")
                if not isinstance(evidence, str) or not evidence:
                    continue
                if cwd is not None and not _same_cwd(evidence, cwd):
                    return None
                cwd = evidence
    except OSError:
        return None
    return cwd


def _transcript_session_ids(dispatch: Dispatch, kind: str) -> tuple[set[str], set[str], str, int]:
    if kind == "codex":
        default_root = Path.home() / ".codex" / "sessions"
        root = Path(os.environ.get("DISPATCH_BIND_CODEX_SESSIONS") or default_root)
    else:
        default_root = Path.home() / ".claude" / "projects"
        root = Path(os.environ.get("DISPATCH_BIND_CLAUDE_PROJECTS") or default_root)

    cwd = dispatch.get("cwd")
    window = _session_window(dispatch.spawn_ts, kind)
    if not isinstance(cwd, str) or not cwd or window is None:
        return set(), set(), f"{root} (missing cwd or invalid spawn_ts)", 0
    lower, upper = window
    if kind == "codex":
        days = sorted({datetime.fromtimestamp(t).date() for t in window})
        folders = [root / f"{day:%Y}" / f"{day:%m}" / f"{day:%d}" for day in days]
        pattern = "rollout-*.jsonl"
    else:
        # Match the Claude project directory encoding used by dispatch_status.
        folders = _claude_project_folders(root, cwd)
        pattern = "*.jsonl"
    found = set()
    unverified_claude = set()
    oversized_lines = 0
    oversized_in_window = unreadable_in_window = unknown_creation_time = 0
    for folder in folders:
        for path in folder.glob(pattern):
            if kind == "codex":
                head = _first_json_record(path)
                if not head:
                    oversized = head is None
                    if oversized:
                        oversized_lines += 1
                    in_window = _rollout_created_in_window(path, lower, upper)
                    if in_window is None:
                        unknown_creation_time += 1
                    elif in_window:
                        if oversized:
                            oversized_in_window += 1
                        else:
                            unreadable_in_window += 1
                    continue
                sid, started = _codex_metadata(head, cwd)
            else:
                sid, started = _claude_metadata(path)
            if sid is None or started is None or not lower <= started <= upper:
                continue
            if kind == "claude":
                evidence = _claude_transcript_cwd(path, sid)
                if evidence is None:
                    unverified_claude.add(sid)
                if not _same_cwd(evidence, cwd):
                    continue
            found.add(sid)
    locations = ", ".join(str(folder / pattern) for folder in folders)
    if unreadable_in_window or oversized_in_window or unknown_creation_time:
        raise ValueError(
            f"session candidates={len(found)}; searched {locations}; "
            f"blocked by rollout first lines: unreadable in window={unreadable_in_window}, "
            f"oversized in window={oversized_in_window}, unknown creation time={unknown_creation_time}"
        )
    return found, unverified_claude, locations, oversized_lines


def _conversation_ids(
    dispatch: Dispatch, *, include_resumes: bool = True, own: bool = False,
) -> set[str]:
    fields = _CONVERSATION_ID_FIELDS + _RESUME_ID_FIELDS if include_resumes else _CONVERSATION_ID_FIELDS
    # An older status run could pin a sibling's Claude log to a non-Claude row:
    # that is not this row's own conversation.
    if own and child_kind(dispatch) not in (None, *CLAUDE_CHILD_KINDS):
        fields = tuple(key for key in fields if key != "claude_session_id")
    return {sid for key in fields
            if (sid := _session_uuid(dispatch.get(key))) is not None}


def _recorded_session_id(dispatch: Dispatch) -> str | None:
    if sid := _session_uuid(dispatch.get("agent_session_id")):
        return sid
    ids = _conversation_ids(dispatch, own=True)
    return next(iter(ids)) if len(ids) == 1 else None


def _tab_session_value(tab: dict[str, Any]) -> Any:
    value = tab.get("agentSessionId")
    return tab.get("claudeSessionId") if value in (None, "") else value


def _pane_kind_index(tabs: list[dict[str, Any]]) -> dict[str, set[str]]:
    pane_kinds: dict[str, set[str]] = {}
    for tab in tabs:
        tab_id, kind = tab.get("sessionId"), _agent_kind(tab.get("agentKind"))
        if isinstance(tab_id, str) and kind is not None:
            pane_kinds.setdefault(tab_id, set()).add(kind)
    return pane_kinds


def _unbound_peer_tab(
    tabs: list[dict[str, Any]], tab_session_id: str | None, cwd: str | None, kind: str,
) -> str | None:
    if cwd is None:
        return None
    for tab in tabs:
        peer_id = tab.get("sessionId")
        if (isinstance(peer_id, str) and peer_id and peer_id != tab_session_id
                and _agent_kind(tab.get("agentKind")) == kind
                and _same_cwd(tab.get("cwd"), cwd)
                and _tab_session_value(tab) in (None, "")):
            return peer_id
    return None


@dataclass(frozen=True)
class _SessionSearch:
    candidates: set[str]
    source: str
    locations: str
    kind: str | None = None
    pane_kinds: dict[str, set[str]] = field(default_factory=dict)
    tabs: list[dict[str, Any]] = field(default_factory=list)
    oversized_lines: int = 0
    unverified: set[str] = field(default_factory=set)


def _search_session(dispatch: Dispatch) -> _SessionSearch:
    if dispatch.tab_session_id is None:
        raise ValueError("mycmux panes: dispatch has no tab_session_id")
    tabs, locations = _mycmux_tabs()
    matches = [tab for tab in tabs if tab.get("sessionId") == dispatch.tab_session_id]
    if not matches:
        raise ValueError(f"{locations}: target tab {dispatch.tab_session_id!r} is missing")

    found = set()
    for tab in matches:
        kind = tab.get("agentKind")
        if kind not in (None, "") and _agent_kind(kind) is None:
            raise ValueError(f"{locations}: target tab has unsupported agentKind {kind!r}")
        value = _tab_session_value(tab)
        if value in (None, ""):
            continue
        sid = _session_uuid(value)
        if sid is None:
            raise ValueError(f"{locations}: target tab returned an invalid conversation ID")
        found.add(sid)
    if found:
        return _SessionSearch(found, "mycmux", locations)

    pane_kinds = _pane_kind_index(tabs)
    kind = _dispatch_agent_kind(dispatch, pane_kinds)
    if kind is None:
        raise ValueError(f"session candidates=0; searched {locations}; agent kind is unknown or conflicting")
    spawn_time = _epoch(dispatch.spawn_ts)
    if spawn_time is not None:
        remaining = ceil(spawn_time + _INFERENCE_MIN_AGE_SECONDS - time.time())
        if remaining > 0:
            raise _InferenceTooEarly(
                f"session inference must wait {remaining} more seconds after spawn"
            )
    source = "codex-rollout" if kind == "codex" else "claude-transcript"
    found, unverified, paths, oversized = _transcript_session_ids(dispatch, kind)
    return _SessionSearch(found, source, f"{locations}; {source}: {paths}", kind,
                          pane_kinds, tabs, oversized, unverified)


def _choose_session(
    search: _SessionSearch, original: Dispatch, target: Dispatch, dispatches: list[Dispatch],
) -> str:
    found = search.candidates
    if search.kind is not None:
        cwd = target.get("cwd")
        previous_cwd = original.get("cwd")
        changed_cwd = (previous_cwd is not None or cwd is not None) and not _same_cwd(previous_cwd, cwd)
        if changed_cwd or _dispatch_agent_kind(target, search.pane_kinds) != search.kind:
            raise ValueError("dispatch cwd or agent kind changed during session lookup")

        window = _session_window(target.spawn_ts, search.kind)
        claimed = {
            sid for tab in search.tabs if tab.get("sessionId") != target.tab_session_id
            if (sid := _session_uuid(_tab_session_value(tab))) is not None
        }
        peer_conversations: dict[str, set[str | None]] = {}
        for tab in search.tabs:
            peer_id = tab.get("sessionId")
            if (isinstance(peer_id, str) and peer_id and peer_id.strip() == peer_id
                    and peer_id != target.tab_session_id):
                peer_conversations.setdefault(peer_id, set()).add(_session_uuid(_tab_session_value(tab)))
        owned_elsewhere = {
            sid for ids in peer_conversations.values() if len(ids) == 1
            for sid in ids if sid is not None
        }
        overlap = None
        if window is not None:
            for other in dispatches:
                if other is target:
                    continue
                other_spawn = _epoch(other.spawn_ts)
                # Only a dispatch launched after our window can be a later resume.
                if other_spawn is None or other_spawn <= window[1]:
                    claimed.update(_conversation_ids(other))
                    # Older Claude handoffs can carry the conversation UUID as tab_id.
                    if (tab_id := _session_uuid(other.get("tab_id"))) is not None:
                        claimed.add(tab_id)

                other_kind = _dispatch_agent_kind(other, search.pane_kinds)
                # A non-Claude row's claude_session_id settles it only when it names one of
                # the logs searched here, not a Claude log an older status run pinned to it.
                settled = (_conversation_ids(other, include_resumes=False, own=True)
                           or _conversation_ids(other, include_resumes=False) & found)
                if (overlap is not None or cwd is None or other_kind not in (None, search.kind)
                        or not _same_cwd(other.get("cwd"), cwd) or settled):
                    continue
                other_window = _session_window(other.spawn_ts, other_kind or search.kind)
                if other_window is not None and max(window[0], other_window[0]) <= min(window[1], other_window[1]):
                    kind_note = "the same" if other_kind is not None else "an unknown"
                    overlap = (
                        f"overlapping unbound dispatch {other.dispatch_id} "
                        f"has the same cwd and {kind_note} agent kind"
                    )
        found = found - claimed
        unresolved = search.unverified - owned_elsewhere
        if unresolved:
            raise ValueError(
                f"session candidates={len(found)}; searched {search.locations}; "
                f"could not verify cwd for {len(unresolved)} Claude transcript(s) in window"
            )
        blocked = overlap
        if blocked is None and (peer_tab := _unbound_peer_tab(search.tabs, target.tab_session_id, cwd, search.kind)):
            blocked = f"unbound mycmux tab {peer_tab!r} has the same cwd and agent kind"
        if blocked is not None:
            raise ValueError(f"session candidates={len(found)}; searched {search.locations}; {blocked}")

    if len(found) != 1:
        raise ValueError(f"session candidates={len(found)}; searched {search.locations}")
    return next(iter(found))


_LOCKS = threading.local()


@contextmanager
def _append_lock(ledger: Path) -> Iterator[None]:
    """append / update が追記する間の鍵。close・reconcile・bind と同じ鍵 (SK-r1-06)。"""
    ledger.parent.mkdir(parents=True, exist_ok=True)
    ledger.open("ab").close()  # 鍵は台帳のファイルに掛けるので、最初の追記の前に作っておく
    with _bind_lock(ledger):
        yield


@contextmanager
def _bind_lock(ledger: Path) -> Iterator[None]:
    """Serialize append, update, bind, close and reconcile commits without a sidecar file.

    The lock is re-entrant within one thread (bind and close append through update_record
    while holding it). Another thread or process still waits.
    """
    held = _LOCKS.__dict__.setdefault("held", {})
    key = os.path.normcase(os.path.abspath(ledger))
    if held.get(key):
        held[key] += 1
        try:
            yield
        finally:
            held[key] -= 1
        return
    with ledger.open("rb") as stream:
        if os.name == "nt":
            import msvcrt

            # Lock a byte beyond the ledger data so ordinary reads and appends still work.
            stream.seek(1 << 40)
            acquire = partial(msvcrt.locking, stream.fileno(), msvcrt.LK_NBLCK, 1)
            release = partial(msvcrt.locking, stream.fileno(), msvcrt.LK_UNLCK, 1)
        else:
            import fcntl

            acquire = partial(fcntl.flock, stream.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            release = partial(fcntl.flock, stream.fileno(), fcntl.LOCK_UN)

        deadline = None  # 待つ必要が出た時だけ時計を読む (鍵が空いている普通の追記は時計に触れない)
        while True:
            try:
                acquire()
                break
            except OSError as exc:
                if exc.errno not in (errno.EACCES, errno.EAGAIN, errno.EDEADLK):
                    raise
                if deadline is None:
                    deadline = time.monotonic() + _BIND_LOCK_TIMEOUT
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise ValueError(
                        f"timed out waiting for the ledger bind lock after {_BIND_LOCK_TIMEOUT} seconds"
                    ) from exc
                time.sleep(min(0.05, remaining))
        held[key] = 1
        try:
            yield
        finally:
            held.pop(key, None)
            release()


def _bind_target(ledger: Path, args: argparse.Namespace, dispatches: list[Dispatch]) -> Dispatch:
    spawn_ts, candidates = resolve_run_key(
        ledger, args.slug, args.spawn_ts, args.tab_session_id, dispatches=dispatches,
    )
    if candidates is not None:
        raise ValueError(
            f"spawn_ts {args.spawn_ts!r} matches no run of {args.slug}; "
            f"known runs: {', '.join(candidates)}"
        )
    if args.tab_session_id is not None:
        matches = [
            d for d in find_dispatches(dispatches, args.slug)
            if d.tab_session_id == args.tab_session_id
        ]
    else:
        matches = find_dispatches(dispatches, args.slug, spawn_ts)
    if len(matches) != 1:
        raise ValueError(f"dispatch matches={len(matches)} for {args.slug}; expected 1")
    return matches[0]


_GUESSED_SOURCES = frozenset({"codex-rollout", "claude-transcript"})


def _binding_changes(
    target: Dispatch, goal_id: str | None, session_id: str | None, replace: bool,
    *, explicit_agent: bool,
) -> dict[str, Any]:
    changes = {}
    for key, value in (("goal_id", goal_id), ("agent_session_id", session_id)):
        if value is None:
            continue
        prior = target.get(key)
        same_id = value == prior or (key == "agent_session_id" and value == _session_uuid(prior))
        if same_id:
            # 推した番号と同じ番号が明示で来たら、given の行を書いて出どころを上げる (P1c 最終点検 A-3)
            if key == "agent_session_id" and explicit_agent and target.get("bound_by") in _GUESSED_SOURCES:
                changes[key] = value
            continue
        if prior is not None and prior != "":
            if not replace:
                advice = "; use --replace" if explicit_agent else ""
                raise ValueError(f"{key} is already set to a different value{advice}")
            changes[f"replaced_{key}"] = prior
        changes[key] = value
    return changes


_MAX_DELIVERABLES_PER_BIND = 20
_MAX_DELIVERABLES_PER_DISPATCH = 200
_DRIVE_PATH_RE = re.compile(r"^[A-Za-z]:[/\\]")
_DELIVERABLE_CONTROL_RE = re.compile(r"[\x00-\x1f\x7f-\x9f\u2028\u2029]")


def _normalize_deliverable(value: str) -> str:
    if not 3 <= len(value) <= 1000:
        raise ValueError("--deliverable must be 3 to 1000 characters long")
    if _DELIVERABLE_CONTROL_RE.search(value):
        raise ValueError("--deliverable must not contain line breaks or control characters")

    drive_path = bool(_DRIVE_PATH_RE.match(value))
    if drive_path or value.startswith("/"):
        value = value.replace("\\", "/")
        path = value
    elif value.startswith("https://"):
        try:
            url = urlsplit(value)
            host = url.hostname
            _ = url.port  # Check the optional port before accepting the URL.
        except ValueError:
            raise ValueError("--deliverable requires a valid https:// URL") from None
        if not host or "\\" in value or any(char.isspace() for char in value):
            raise ValueError("--deliverable requires a valid https:// URL")
        if url.username is not None:
            raise ValueError("--deliverable URL must not contain embedded credentials")
        path = unquote(url.path).replace("\\", "/")
    else:
        raise ValueError("--deliverable requires an absolute path or an https:// URL")

    parts = path.casefold().split("/")
    if drive_path:
        # Windows can strip trailing spaces and dots and attach a stream to a filename.
        parts = [part.partition(":")[0].rstrip(" .") for part in parts]
    name = next((part for part in reversed(parts) if part not in ("", ".")), "")
    if name == ".env" or name.startswith((".env.", "credentials")) or "tokens" in parts[:-1]:
        raise ValueError("--deliverable refers to a protected filename or tokens directory")
    return value


def _deliverable_key(value: str) -> str:
    return value.casefold() if _DRIVE_PATH_RE.match(value) else value


def _merge_deliverables(existing: Any, requested: list[str]) -> list[str]:
    if not isinstance(existing, list) or any(not isinstance(item, str) for item in existing):
        raise ValueError("stored deliverables must be a list of strings")
    merged: dict[str, str] = {}
    for item in existing:
        value = _normalize_deliverable(item)
        merged.setdefault(_deliverable_key(value), value)
    previous_count = len(merged)
    for value in requested:
        merged.setdefault(_deliverable_key(value), value)
    if len(merged) > _MAX_DELIVERABLES_PER_DISPATCH:
        raise ValueError(f"dispatch allows at most {_MAX_DELIVERABLES_PER_DISPATCH} deliverables")
    # Repeating a known value is a no-op, including for older spellings in the ledger.
    return existing if len(merged) == previous_count else list(merged.values())


def _run_bind(ledger: Path, args: argparse.Namespace) -> int:
    reply: dict[str, Any] = {
        "ok": False, "slug": args.slug, "tab_session_id": args.tab_session_id,
        "goal_id": args.goal_id, "agent_session_id": None, "bound_by": None, "deliverables": [],
        "wrote": False, "wrote_fields": [], "reason": None,
    }
    search = None
    try:
        validate_slug(args.slug)
        if args.tab_session_id == "" or args.spawn_ts == "":
            raise ValueError("the dispatch selector must not be empty")
        if args.goal_id is not None and not _GOAL_ID_RE.fullmatch(args.goal_id):
            raise ValueError("invalid --goal-id: expected 3-200 characters from A-Z a-z 0-9 _ . : -")
        session_id = _session_uuid(args.agent_session_id)
        explicit_agent = session_id is not None
        if args.agent_session_id is not None and not explicit_agent:
            raise ValueError("invalid --agent-session-id: expected a UUID (8-4-4-4-12 hexadecimal)")
        raw_deliverables = args.deliverable
        if len(raw_deliverables) > _MAX_DELIVERABLES_PER_BIND:
            raise ValueError(f"provide at most {_MAX_DELIVERABLES_PER_BIND} --deliverable values per bind")
        deliverables = [_normalize_deliverable(value) for value in raw_deliverables]
        if args.goal_id is None and not (explicit_agent or args.find_session or args.replace or deliverables):
            raise ValueError("provide --goal-id, --agent-session-id, --find-session, or --deliverable")

        original = None
        discovery_error = None
        source = "given" if explicit_agent else None
        if args.find_session or (args.replace and not explicit_agent):
            original = _bind_target(ledger, args, load_dispatches(ledger))
            recorded = _recorded_session_id(original)
            reply.update(tab_session_id=original.tab_session_id,
                         agent_session_id=recorded or original.get("agent_session_id"),
                         bound_by=original.get("bound_by"))
            if args.replace:
                raise ValueError("--replace requires an explicit --agent-session-id")
            if recorded is None and not _conversation_ids(original, own=True):
                try:
                    search = _search_session(original)
                except _InferenceTooEarly:
                    raise
                except (OSError, ValueError, OverflowError) as exc:
                    discovery_error = str(exc)

        with nullcontext() if args.dry_run else _bind_lock(ledger):
            loaded = load_result(ledger)
            dispatches = loaded.dispatches
            target = _bind_target(ledger, args, dispatches)
            if target.tab_session_id:
                # 印を持つ便そのものの続きは通す。同じ slug でも別の便の bind は止める (SK-r3-04)
                _refuse_if_close_unknown(loaded.pending_close, target.tab_session_id, target)
            recorded = _recorded_session_id(target)
            existing_deliverables = target.get("deliverables")
            if existing_deliverables is None:
                existing_deliverables = []
            if isinstance(existing_deliverables, list):
                reply["deliverables"] = existing_deliverables
            reply.update(
                tab_session_id=target.tab_session_id,
                goal_id=args.goal_id or target.get("goal_id"),
                agent_session_id=recorded or target.get("agent_session_id"),
                bound_by=target.get("bound_by"),
            )
            if original is not None:
                if (original.spawn_ts, original.tab_session_id) != (target.spawn_ts, target.tab_session_id):
                    raise ValueError("dispatch identity changed during session lookup")
                if recorded is not None:
                    discovery_error = None
                elif _conversation_ids(target, own=True):
                    discovery_error = "recorded conversation ID fields disagree"
                elif search is not None:
                    try:
                        session_id = _choose_session(search, original, target, dispatches)
                        source = search.source
                    except ValueError as exc:
                        discovery_error = str(exc)
                elif discovery_error is None:
                    discovery_error = "recorded conversation ID changed during session lookup"

            if discovery_error is not None and args.goal_id is None:
                raise ValueError(discovery_error)
            changes = _binding_changes(
                target, args.goal_id, session_id, args.replace, explicit_agent=explicit_agent,
            )
            if deliverables:
                merged = _merge_deliverables(existing_deliverables, deliverables)
                # A failed session lookup keeps the existing goal-only partial write.
                if discovery_error is None and merged != existing_deliverables:
                    changes["deliverables"] = merged
                    reply["deliverables"] = merged
            if session_id is not None:
                reply.update(agent_session_id=session_id, bound_by=source)
            fields = [key for key in ("goal_id", "agent_session_id", "deliverables") if key in changes]
            if args.dry_run:
                plan = "would bind" if fields else "unchanged"
                action = f"dry-run: {plan} {target.dispatch_id}"
            elif fields:
                now = local_timestamp()
                if "goal_id" in changes:
                    changes.update(goal_bound_by="given", goal_bound_at=now)
                if "agent_session_id" in changes:
                    changes.update(bound_by=source, bound_at=now)
                if "deliverables" in changes:
                    changes.update(deliverables_at=now, deliverables_by="given")
                update_record(
                    ledger, slug=target.slug, spawn_ts=target.spawn_ts,
                    tab_session_id=target.tab_session_id, ledger_ts=now, **changes,
                )
                reply.update(wrote=True, wrote_fields=fields)
                action = "bound"
            else:
                action = "unchanged"
        reply.update(
            ok=discovery_error is None,
            reason=f"{discovery_error}; {action}" if discovery_error is not None else action,
        )
    except (OSError, ValueError, OverflowError) as exc:
        reply["reason"] = str(exc)

    code = 0 if reply["ok"] else 2
    if code != 0 and reply["wrote_fields"] == ["goal_id"]:
        code = 3
        reply["reason"] = f"goal_id だけ書いた: {reply['reason']}"
    if search is not None and search.oversized_lines:
        reply["reason"] += f"; oversized first lines skipped={search.oversized_lines}"
    print(json.dumps(reply, ensure_ascii=True))
    return code


# --- repair -------------------------------------------------------------------

_VALID_ESCAPES = set('"\\/bfnrt')


def fix_backslash_escapes(text: str) -> str:
    """JSON として不正なバックスラッシュを `\\\\` へ直す (Windows パスの生書き対策)."""
    out: list[str] = []
    index = 0
    length = len(text)
    while index < length:
        char = text[index]
        if char != "\\":
            out.append(char)
            index += 1
            continue
        nxt = text[index + 1] if index + 1 < length else ""
        if nxt in _VALID_ESCAPES:
            out.append(char)
            out.append(nxt)
            index += 2
            continue
        if nxt == "u" and re.match(r"[0-9a-fA-F]{4}", text[index + 2 : index + 6] or ""):
            out.append(text[index : index + 6])
            index += 6
            continue
        out.append("\\\\")
        index += 1
    return "".join(out)


def split_concatenated_objects(text: str) -> list[str]:
    """1行に連結された複数 JSON オブジェクトを分割する (文字列内の括弧は無視)."""
    chunks: list[str] = []
    depth = 0
    in_string = False
    escaped = False
    start: int | None = None
    for index, char in enumerate(text):
        if in_string:
            if escaped:
                escaped = False
            elif char == "\\":
                escaped = True
            elif char == '"':
                in_string = False
            continue
        if char == '"':
            in_string = True
            continue
        if char == "{":
            if depth == 0:
                start = index
            depth += 1
            continue
        if char == "}":
            depth -= 1
            if depth == 0 and start is not None:
                chunks.append(text[start : index + 1])
                start = None
    return chunks


def parse_line(raw: str) -> tuple[list[dict[str, Any]], bool]:
    """1行を 0..n レコードへ復元する。戻り値 = (レコード列, 修復したか)."""
    stripped = raw.strip()
    if not stripped:
        return [], False
    try:
        value = json.loads(stripped)
        if isinstance(value, dict):
            return [value], False
    except json.JSONDecodeError:
        pass

    for candidate, repaired in ((stripped, True), (fix_backslash_escapes(stripped), True)):
        chunks = split_concatenated_objects(candidate)
        records: list[dict[str, Any]] = []
        ok = bool(chunks)
        for chunk in chunks:
            try:
                parsed = json.loads(chunk)
            except json.JSONDecodeError:
                try:
                    parsed = json.loads(fix_backslash_escapes(chunk))
                except json.JSONDecodeError:
                    ok = False
                    break
            if not isinstance(parsed, dict):
                ok = False
                break
            records.append(parsed)
        if ok and records:
            return records, repaired
    return [], False


def derive_dated_slug(record: dict[str, Any]) -> str | None:
    """日付なし slug に YYMMDD 接頭辞を与える (dispatch dir → ts の順で根拠を取る)."""
    slug = record.get("slug")
    if not isinstance(slug, str) or not slug:
        return None
    if _DATED_PREFIX_RE.match(slug):
        return slug
    pattern = re.compile(r"(\d{6})-" + re.escape(slug) + r"(?=[\\/]|$)")
    for key in ("dir", "spec", "done_path", "cwd", "out"):
        value = record.get(key)
        if isinstance(value, str):
            match = pattern.search(value)
            if match:
                return f"{match.group(1)}-{slug}"
    ts = record.get("ts")
    if isinstance(ts, str):
        match = re.match(r"(\d{4})-(\d{2})-(\d{2})", ts)
        if match:
            return f"{match.group(1)[2:]}{match.group(2)}{match.group(3)}-{slug}"
    return None


@dataclass
class RepairStats:
    total_lines: int = 0
    parsable_before: int = 0
    records_after: int = 0
    repaired_lines: list[int] = field(default_factory=list)
    split_lines: list[int] = field(default_factory=list)
    unrecoverable_lines: list[int] = field(default_factory=list)
    renamed_slugs: dict[str, str] = field(default_factory=dict)
    camel_keys_fixed: int = 0
    dispatches_before: int = 0
    dispatches_after: int = 0
    backup_path: str = ""
    unrecoverable_path: str = ""

    def as_dict(self) -> dict[str, Any]:
        return {
            "total_lines": self.total_lines,
            "parsable_before": self.parsable_before,
            "records_after": self.records_after,
            "repaired_lines": self.repaired_lines,
            "split_lines": self.split_lines,
            "unrecoverable_lines": self.unrecoverable_lines,
            "renamed_slugs": self.renamed_slugs,
            "camel_keys_fixed": self.camel_keys_fixed,
            "dispatches_before": self.dispatches_before,
            "dispatches_after": self.dispatches_after,
            "backup_path": self.backup_path,
            "unrecoverable_path": self.unrecoverable_path,
        }


def _backup_path(path: Path) -> Path:
    candidate = path.with_name(path.name + BACKUP_SUFFIX)
    if not candidate.exists():
        return candidate
    stamp = datetime.now().strftime("%H%M%S")
    return path.with_name(f"{path.name}{BACKUP_SUFFIX}-{stamp}")


def repair(path: Path | str = DEFAULT_LEDGER, *, dry_run: bool = False) -> RepairStats:
    """台帳を正規化する (camel→snake / 連結行分割 / エスケープ復元 / slug 日付付与)。

    書き戻す repair は、読み・控え・書き戻しを append / update / close と同じ鍵の中で続けて行う。
    鍵の外で読むと、その間に確定した追記を書き戻しで巻き戻す (SK-r2-15)。
    """
    path = Path(path)
    if not path.is_file():
        return RepairStats()
    if dry_run:
        return _repair_locked(path, dry_run=True)
    with _bind_lock(path):
        return _repair_locked(path, dry_run=False)


def _repair_locked(path: Path, *, dry_run: bool) -> RepairStats:
    stats = RepairStats()

    stats.dispatches_before = len(load_dispatches(path))
    raw_lines = [
        (i, line)
        for i, line in enumerate(
            path.read_text(encoding="utf-8-sig", errors="replace").splitlines(), 1
        )
        if line.strip()
    ]
    stats.total_lines = len(raw_lines)

    repaired: list[dict[str, Any]] = []
    unrecoverable: list[dict[str, Any]] = []
    for lineno, raw in raw_lines:
        try:
            direct = json.loads(raw.strip())
            direct_ok = isinstance(direct, dict)
        except json.JSONDecodeError:
            direct_ok = False
        if direct_ok:
            stats.parsable_before += 1
        records, was_repaired = parse_line(raw)
        if not records:
            stats.unrecoverable_lines.append(lineno)
            unrecoverable.append({"source_line": lineno, "raw": raw})
            continue
        if len(records) > 1:
            stats.split_lines.append(lineno)
        if was_repaired and lineno not in stats.split_lines:
            stats.repaired_lines.append(lineno)
        for record in records:
            camel = [k for k in record if isinstance(k, str) and snake_key(k) != k]
            stats.camel_keys_fixed += len(camel)
            normalized = normalize_record(record)
            slug = normalized.get("slug")
            dated = derive_dated_slug(normalized)
            if isinstance(slug, str) and dated and dated != slug:
                stats.renamed_slugs[slug] = dated
                normalized["slug"] = dated
                normalized.setdefault("slug_legacy", slug)
            repaired.append(normalized)

    stats.records_after = len(repaired)
    if dry_run:
        return stats

    backup = _backup_path(path)
    backup.write_bytes(path.read_bytes())
    stats.backup_path = str(backup)

    body = "".join(json.dumps(rec, ensure_ascii=True) + "\n" for rec in repaired)
    path.write_text(body, encoding="ascii", newline="\n")

    if unrecoverable:
        quarantine = path.with_name(UNRECOVERABLE_NAME)
        with quarantine.open("a", encoding="ascii", newline="\n") as stream:
            for item in unrecoverable:
                stream.write(json.dumps(item, ensure_ascii=True) + "\n")
        stats.unrecoverable_path = str(quarantine)

    stats.dispatches_after = len(load_dispatches(path))
    return stats


# --- close / reconcile --------------------------------------------------------


def _live_tabs(*, timeout: float | None = None) -> tuple[list[dict[str, Any]], set[str]]:
    # An absence decision must use the live registry, including stopped tabs.
    kwargs = {"timeout": timeout} if timeout is not None else {}
    tabs, source = _mycmux_tabs(use_bind_fixture=False, **kwargs)
    session_ids: set[str] = set()
    for tab in tabs:
        session_id = tab.get("sessionId")
        if (not isinstance(session_id, str) or not session_id
                or session_id != session_id.strip() or session_id in session_ids):
            raise ValueError(f"{source} returned an invalid or duplicate tab session ID")
        session_ids.add(session_id)
    return tabs, session_ids


def _live_tab_session_ids() -> set[str]:
    return _live_tabs()[1]


# これを超える数を reconcile --apply でまとめて閉じるときは --max-candidates の明示が要る (2026-12-05 点検 指摘 1)
MAX_RECONCILE_CANDIDATES = 20
_ABSENCE_RECHECK_SECONDS = 3


def _registry_problem(live_ids: set[str]) -> str | None:
    """一覧を「タブが消えた」の判断に使ってよいか。使えないなら理由を返す (2026-12-05 点検 指摘 1)。

    別の mycmux (--profile) の中から撃つと、その mycmux の一覧が返り、本物の台帳の生きた席が全部
    消えたように見える。mycmux の起動直後は、復元の途中で一覧が欠ける。
    """
    if not live_ids:
        return "mycmux returned no tabs (still starting, or another mycmux)"
    runtime = os.environ.get("MYCMUX_RUNTIME_DIR")
    if runtime:
        # mycmux CLI は値を Path(値) のまま使う (~ を展開せず、相対なら作業フォルダの下を見る)。
        # 比べるのも CLI が実際に見る場所にする (SK-r2-02)
        if not Path(runtime).is_absolute():
            return (f"MYCMUX_RUNTIME_DIR is not an absolute path ({runtime}); the mycmux CLI would read it "
                    "relative to the working directory")
        # `..` を含む指定は、字面を畳むとリンクの手前で消えて既定に見えるが、OS はリンクをたどった先を
        # 開く。畳んで比べる (abspath) ことをせず、止める (SK-r3-02)
        if ".." in Path(runtime).parts:
            return (f"MYCMUX_RUNTIME_DIR contains a '..' element ({runtime}); it may name another location "
                    "than it looks like once links are followed")
        try:
            # 両方を実体 (リンクをたどった先) に解いてから比べる。解けなければ、既定と同じとは言えない
            default_runtime = os.path.normcase(os.path.realpath(Path.home() / ".mycmux"))
            given_runtime = os.path.normcase(os.path.realpath(runtime))
        except (OSError, ValueError, RuntimeError):
            return f"MYCMUX_RUNTIME_DIR could not be resolved to a real location ({runtime})"
        if given_runtime != default_runtime:
            return f"MYCMUX_RUNTIME_DIR is not the default mycmux ({runtime})"
    own = os.environ.get("MYCMUX_PANE_SESSION_ID")
    if own and own not in live_ids:
        return "the calling seat's own tab is not in the list (another mycmux, or the list is still loading)"
    return None


def _recheck_tab_session_ids(live_ids: set[str], *, refusal: str, list_ids=None) -> set[str]:
    if problem := _registry_problem(live_ids):
        raise ValueError(f"{refusal}: {problem}")
    time.sleep(_ABSENCE_RECHECK_SECONDS)
    second_ids = (list_ids or _live_tab_session_ids)()
    if problem := _registry_problem(second_ids):
        raise ValueError(f"{refusal}: {problem} (second listing)")
    return second_ids


def _spawn_datetime(spawn_ts: str) -> datetime:
    if spawn_ts.endswith("Z"):
        spawn_ts = spawn_ts[:-1] + "+00:00"
    return datetime.fromisoformat(spawn_ts).astimezone(timezone.utc)


def _newest_open_by_slug(dispatches: Iterable[Dispatch]) -> dict[str, Dispatch]:
    by_slug: dict[str, list[Dispatch]] = {}
    for dispatch in dispatches:
        if not dispatch.closed:
            by_slug.setdefault(dispatch.slug, []).append(dispatch)

    newest: dict[str, Dispatch] = {}
    for slug, runs in by_slug.items():
        try:
            # For equal instants, max keeps the later dispatch from the ledger.
            newest[slug] = max(reversed(runs), key=lambda d: _spawn_datetime(d.spawn_ts))
        except (ValueError, OverflowError, OSError):
            # One unreadable timestamp makes the whole slug use the ledger's order.
            newest[slug] = runs[-1]
    return newest


def _listed_open_tabs_by_slug(dispatches: Iterable[Dispatch], live_ids: set[str]) -> dict[str, set[str]]:
    by_slug: dict[str, set[str]] = {}
    for dispatch in dispatches:
        tab = dispatch.tab_session_id
        if not dispatch.closed and tab is not None and tab in live_ids:
            by_slug.setdefault(dispatch.slug, set()).add(tab)
    return by_slug


def _dispatch_summary(dispatch: Dispatch) -> dict[str, Any]:
    return {
        "slug": dispatch.slug,
        "spawn_ts": dispatch.spawn_ts,
        "tab_session_id": dispatch.tab_session_id,
        "status": dispatch.status,
    }


def _fallback_done_markers(directory: Path, *, wide: bool = False) -> list[Path]:
    """レーン別も含めて列挙する。読めないフォルダを空として扱わない。"""
    found, failure = [], None
    prefix, suffix = os.path.normcase("DONE"), os.path.normcase(".md")
    with os.scandir(directory) as entries:
        for entry in entries:
            name = os.path.normcase(entry.name)
            lane = wide and re.search(r"(?<![A-Za-z])DONE(?![A-Za-z])", entry.name[:-3], re.I | re.ASCII)
            if not name.endswith(suffix) or not (name.startswith(prefix) or lane):
                continue
            try:
                leaves_file = S_ISREG(entry.stat().st_mode) if wide else entry.is_file()
                if leaves_file:
                    found.append(directory / entry.name)
            except FileNotFoundError:
                continue
            except OSError as exc:
                if wide:
                    raise
                failure = exc
    if failure is not None and not found:
        raise failure
    return sorted(found)


def _done_marker_state(directory: Path) -> bool | None:
    try:
        return bool(_fallback_done_markers(directory))
    except OSError:
        return None


def _has_done_marker(directory: Path) -> bool:
    return _done_marker_state(directory) is True


def _drive_or_root_only(spec: str) -> bool:
    """Windows の「ドライブだけ」「ルートだけ」の指定 (ドライブ文字とコロンの直後に名前が続く形、先頭がバックスラッシュ 1 つだけの形)。

    どちらも絶対ではなく、便の基点にも結び付かない (そのドライブの今の位置・今のドライブのルートを指す)。
    """
    if Path(spec).is_absolute():
        return False
    windows = PureWindowsPath(spec)
    return bool(windows.drive or windows.root) and not windows.is_absolute()


def named_done_markers(dispatch: Dispatch) -> list[Path]:
    """台帳で名指しした印。ファイルがまだ無くてもパスを返す。"""
    directory = dispatch.get("dir")
    base = Path(directory) if isinstance(directory, str) and directory else None
    paths = []
    for field in ("done_file", "done_path", "done_marker"):
        value = dispatch.get(field)
        if not isinstance(value, str) or not value:
            continue
        target = Path(value)
        if _drive_or_root_only(value) or (not target.is_absolute() and not (base and base.is_absolute())):
            raise ValueError("完了の印の絶対パスを決められません")
        paths.append(target if target.is_absolute() else base / target)
    return list(dict.fromkeys(paths))


def done_markers(dispatch: Dispatch, wide: bool = False) -> list[Path]:
    """見つかった完了の印。名指しがあれば、同じフォルダの他の印は使わない。"""
    named = named_done_markers(dispatch)
    if named:
        found, failure = [], None
        for path in named:
            try:
                if S_ISREG(path.stat().st_mode):
                    found.append(path)
            except FileNotFoundError:
                continue
            except OSError as exc:
                if wide:
                    raise
                failure = exc
        if failure is not None and not found:
            raise failure
        return found
    directory = dispatch.get("dir")
    if not isinstance(directory, str) or not directory:
        return []
    base = Path(directory)
    if not base.is_absolute():
        raise ValueError("便のフォルダは絶対パスで指定してください")
    return _fallback_done_markers(base, wide=wide)


def fallback_for_missing_named_marker(dispatch: Dispatch, *, wide: bool = False) -> list[Path]:
    directory = dispatch.get("dir")
    if not directory or not named_done_markers(dispatch):
        return []
    base = Path(directory)
    if not base.is_absolute():
        raise ValueError("便のフォルダは絶対パスで指定してください")
    return _fallback_done_markers(base, wide=wide)


def _closure_summary(dispatch: Dispatch) -> dict[str, Any]:
    """調べられなかった印も要検収に数える。"""
    exists, unverified = None, False
    try:
        if dispatch.get("dir") or any(dispatch.get(k) for k in ("done_file", "done_path", "done_marker")):
            exists = bool(done_markers(dispatch))
            if not exists:
                unverified = bool(fallback_for_missing_named_marker(dispatch))
    except (OSError, ValueError):
        unverified = True
    return {**_dispatch_summary(dispatch), "done_file_exists": exists,
            "done_file_unverified": unverified}


def _closed_row(summary: dict[str, Any], *, timestamp: str, reason: str) -> dict[str, Any]:
    return {
        "ts": timestamp,
        **summary,
        "previous_status": summary["status"],
        "status": STATUS_CLOSED,
        "reason": reason,
    }


class _AppendVerificationError(ValueError):
    """The append finished but its position or contents could not be verified."""


class _CloseAfterTabError(ValueError):
    """A ledger error after mycmux confirmed closing the tab."""


class _CloseUnknownError(ValueError):
    """close-tab was sent but timed out: whether the tab closes is unknown (recorded on the run)."""


CloseAfterTabError = _CloseAfterTabError
CloseUnknownError = _CloseUnknownError

def _close_unknown_message(holders: list[Dispatch], tab: str) -> str:
    runs = ", ".join(sorted({d.slug for d in holders}))
    return (
        f"a close-tab request for tab {tab} ({runs}) was sent and its result is unknown (timed out, or not "
        "recorded); not closing it again or handing it to another run. Wait until the tab is gone from the "
        "mycmux list (then run `close` to record it), or, once you have checked the tab, clear the mark with "
        f"`update --slug <slug> --tab-session-id {tab} --set {CLOSE_UNKNOWN_FIELD}=`"
    )


def _refuse_if_close_unknown(pending: dict[str, Dispatch], tab: str, owner: Dispatch | None = None) -> None:
    """タブ tab の閉鎖要求の結果が分からないまま残っていないことを確かめる (SK-r2-03・SK-r3-03)。

    印を持つ便 (owner) 自身の続きは通す。印は便の status と切り離して数えるので、lost や closed の
    便が持つ印でも、別の便への引き継ぎは止まる。
    """
    holder = pending.get(tab)
    if holder is not None and holder is not owner:
        raise ValueError(_close_unknown_message([holder], tab))


def _refuse_if_tab_ownership_changes(path: Path, record: dict[str, Any], tab: str) -> None:
    """この行が、タブ tab の持ち主・結び付きを新しく付ける (または変える) とき、そのタブが閉鎖要求の結果が
    分からない印を持つ別の便のものでないことを確かめる。鍵の中で、行を便へ解いた結果で判断する (SK-r3-04)。

    タブ ID を省いて起動時刻で便を指す `update` も、この判断を通る (その行で初めてタブが付くとき)。
    元の便の印を明示で解く行 (close_unknown_tab を含む) は、この確かめの外。
    """
    if CLOSE_UNKNOWN_FIELD in record:
        return
    replay = _replay_lines(_iter_raw_lines(path))
    target = replay.locate(record)
    if target is not None and target.tab_session_id == tab:
        return
    _refuse_if_close_unknown(replay.pending_close, tab, target)


def _append_closed_rows(ledger: Path, original: bytes, rows: list[dict[str, Any]]) -> None:
    separator = b"\n" if original and not original.endswith(b"\n") else b""
    encoded = _encode_lines(rows)
    expected = original + separator + encoded
    # append/update and older watchers may write without the bind lock.
    if ledger.read_bytes() != original:
        raise ValueError("ledger changed before appending closed rows; rerun the command")
    _write_lines(ledger, rows, separate_last_line=True)

    message = "ledger append verification failed; inspect the ledger before retrying"
    try:
        # Check every serialized JSONL row through its trailing LF. Later appends may follow.
        with ledger.open("rb") as stream:
            observed = stream.read(len(expected))
            if observed == expected:
                return
            # Read further only on error, to distinguish intact rows from an incomplete append.
            boundary = b"" if separator else b"\n"
            rows_present = observed.startswith(original) and (
                b"\n" + encoded in boundary + observed[len(original):] + stream.read()
            )
    except OSError as exc:
        raise _AppendVerificationError(f"closed row append completed; {message} ({exc})") from exc
    progress = "closed rows were written" if rows_present else "closed row append completed; some rows could not be verified"
    raise _AppendVerificationError(f"{progress}; {message}")


def _newer_run_message(newer: Dispatch) -> str:
    tab = newer.tab_session_id
    if tab and tab == tab.strip():
        selector = f"tab_session_id={tab!r}"
        command = f"`close --slug {newer.slug} --tab-session-id <newer tab_session_id>`"
    elif newer.spawn_ts:
        selector = f"spawn_ts={newer.spawn_ts!r}, no usable tab_session_id"
        command = f"`update --slug {newer.slug} --spawn-ts <newer spawn_ts> --status closed`"
    else:
        selector = "no usable tab_session_id or spawn_ts"
        command = "check the newer run's identity in the ledger"
    return (
        f"{newer.slug} has a newer open run ({selector}). Handle that run first; when it is ready to close, {command}. "
        "If the older tab is already gone and only its ledger entry needs closing, use "
        f"`update --slug {newer.slug} --tab-session-id <older tab_session_id> --status closed`. "
        "That update may affect readers that group by slug."
    )


def _close_target(
    dispatches: list[Dispatch], args: argparse.Namespace, *, tab_session_id: str | None = None,
) -> Dispatch:
    runs = find_dispatches(dispatches, args.slug)
    selected_tab = tab_session_id or args.tab_session_id
    if selected_tab is not None:
        matches = [d for d in runs if d.tab_session_id == selected_tab
                   and (not args.spawn_ts or d.spawn_ts == args.spawn_ts)]
    else:
        if len(runs) > 1:
            raise ValueError(f"{args.slug} has multiple runs; specify --tab-session-id")
        matches = [d for d in runs if args.spawn_ts and d.spawn_ts == args.spawn_ts]
    if len(matches) != 1:
        raise ValueError(f"dispatch matches={len(matches)} for {args.slug}; expected 1")
    dispatch = matches[0]
    if not dispatch.closed:
        newest = _newest_open_by_slug(runs)[dispatch.slug]
        if newest is not dispatch:
            raise ValueError(_newer_run_message(newest))
    return dispatch


def _already_closed(
    dispatch: Dispatch, *, tab_closed: bool = False, close_error: ValueError | None = None,
) -> dict[str, Any]:
    result = {**_dispatch_summary(dispatch), "wrote": False, "tab_closed": tab_closed, "reason": "already-closed"}
    if close_error is not None:
        result["close_tab_error"] = str(close_error)
    return result


def _role_rows(data: bytes) -> list[dict[str, Any]]:
    """役割 (kind) の判定に使う行を、書かれた順のまま (便ごとにまとめずに) 返す。

    タブ ID を省いた更新の行 (--spawn-ts と --set kind=bokan だけ) は、台帳の読み手と同じ決まりで
    付く便と、その時点のタブへ解いてから並べる。解かないと、母艦に変えた便の古い「子」の行が残る (SK-r2-01)。
    """
    records = []
    for line in data.decode("utf-8-sig", errors="replace").splitlines():
        if not line.strip():
            continue
        try:
            record = json.loads(line)
        except (json.JSONDecodeError, TypeError):
            continue
        if isinstance(record, dict):
            records.append(record)
    return role_rows_from_records(records)


def _calling_seat(tabs: list[dict[str, Any]]) -> tuple[set[str], bool]:
    """呼び出し元の席のセッション ID と、席を決められたか。

    MYCMUX_PANE_SESSION_ID が引き継がれない子プロセスでも、mycmux の中なら MYCMUX_TAB_ID に当たる
    タブを自分の席として守る (SK-r1-03)。mycmux の中でどちらでも決められないときは False。
    """
    own: set[str] = set()
    session_id = os.environ.get("MYCMUX_PANE_SESSION_ID")
    if session_id:
        own.add(session_id)
    tab_id = os.environ.get("MYCMUX_TAB_ID")
    if tab_id:
        own.update(tab["sessionId"] for tab in tabs if tab.get("id") == tab_id)
    in_mycmux = os.environ.get("MYCMUX_TERM_PROGRAM") == "mycmux"
    return own, bool(own) or not in_mycmux


def _check_close_tab(
    dispatches: list[Dispatch], records: list[dict[str, Any]], dispatch: Dispatch, session_id: str,
    tabs: list[dict[str, Any]],
) -> None:
    # close-tab で閉じてはいけないタブ (2026-12-05 点検 指摘 2・4、2026-12-07 点検 SK-r1-01・03)
    own, identified = _calling_seat(tabs)
    if session_id in own:
        raise ValueError("refusing to close the calling seat's own tab")
    if not identified:
        raise ValueError(
            "refusing to close a tab: the calling seat could not be identified "
            "(MYCMUX_PANE_SESSION_ID is not set and MYCMUX_TAB_ID matches no listed tab)")
    # 母艦の判定は、台帳の物理の行順を保った記録で行う (便ごとにまとめると、古い便の「子」が最後に残る)
    if is_mothership_session(records, session_id):
        raise ValueError("refusing to close a mothership (kind=bokan) seat's tab")
    # タブ単位の「最後の役割」は、同じタブの別の便の行に隠れる (母艦の便 A の後ろに子の便 B の行が来る・K33)。
    # 便ごとの最後の役割でも見て、このタブを母艦として名乗った便が (閉じた便も) 1 つでもあれば、
    # 派遣した席自身のタブではないので、どの便の close でも閉じる要求を出さずに断る。
    mothers = mothership_runs_on_tab(dispatches, session_id)
    if mothers:
        raise ValueError(
            "refusing to close a mothership (kind=bokan) seat's tab: "
            f"run(s) {', '.join(mothers)} registered this tab as a mothership, so it is not this run's own seat. "
            "Close the tab by hand if it really should go, or mark only this run with "
            "`update --slug <slug> --tab-session-id <id> --status closed`")
    sharing = sorted({d.slug for d in dispatches
                      if d is not dispatch and not d.closed and d.tab_session_id == session_id})
    if sharing:
        raise ValueError(
            f"the tab is also used by open run(s) {', '.join(sharing)}; close-tab would end that work too. "
            "Close the tab by hand, or mark only this run with "
            "`update --slug <slug> --tab-session-id <id> --status closed`")


def close_run(
    ledger: Path, slug: str, tab_session_id: str, *, extra_fields: dict[str, Any] | None = None,
    expect_status: str | None = None, spawn_ts: str | None = None,
    before_close=None, list_timeout: float | None = None,
) -> dict[str, Any]:
    """slug の便 (tab_session_id) を、台帳の close と同じ道で閉じる。監視の自動の閉じが使う。

    expect_status は、監視が観測した便の状態。鍵の中・物理の要求の直前に今の状態と照らし、違えば
    LedgerStateChanged で、要求も追記もしない (SK-r3-07)。手の `close` は渡さない。
    """
    args = argparse.Namespace(slug=slug, tab_session_id=tab_session_id, spawn_ts=spawn_ts)
    return _run_close(Path(ledger), args, extra_fields=extra_fields, expect_status=expect_status,
                      before_close=before_close, list_timeout=list_timeout)


def _record_pending_close(ledger: Path, dispatch: Dispatch, tab: str, loaded: LoadResult) -> None:
    """物理の閉じる要求を送る前に、タブの保留を独立した JSON の 1 行として台帳に保存し、読み戻して照らす。

    保存できない・読み戻して照らせないときは、要求の前に止める (SK-r3-05)。末尾に改行の無い台帳でも
    保留は前の行に直結しない (`_write_lines` が先に改行を足す)。

    鍵を持つ時間を延ばさない (SK-r4-08): 便は、鍵を取ったときに読んだ結果 (loaded) から決まった物をそのまま
    使い、行は直接追記し、読み戻しは追記した行の付近 (書く前の末尾から終わりまで) だけを読む。
    要求の前に台帳の全体を読むのは、鍵を取ったときの 1 回だけ。
    """
    problem = None
    try:
        if dispatch not in loaded.dispatches:
            raise ValueError("the run is not in the ledger as it was read under the lock")
        # update_record が付ける行と同じ形 (ts・slug・spawn_ts・tab_session_id・event・保留の欄)
        record: dict[str, Any] = {
            "ts": local_timestamp(), "slug": dispatch.slug, "spawn_ts": dispatch.spawn_ts,
            "tab_session_id": tab, "event": "close-tab-pending",
            CLOSE_UNKNOWN_FIELD: tab, "close_unknown_at": local_timestamp(),
        }
        size_before = ledger.stat().st_size
        _write_line(ledger, record)
        expected = _encode_lines([record])
        with ledger.open("rb") as stream:
            stream.seek(max(0, size_before - 1))
            written = stream.read()
        # 追記した行が、独立の 1 行 (前の行の改行のあと・自分の改行まで) として、書いた形のまま読める
        if b"\n" + expected not in b"\n" + written:
            problem = "the saved mark could not be read back"
    except (OSError, ValueError) as exc:
        problem = str(exc) or type(exc).__name__
    if problem is not None:
        raise ValueError(
            f"could not record the pending close of tab {tab} in the ledger ({problem}); "
            "not sending the close-tab request"
        )


def _clear_pending_close(ledger: Path, dispatch: Dispatch, tab: str, *, event: str) -> None:
    update_record(
        ledger, slug=dispatch.slug, spawn_ts=dispatch.spawn_ts, tab_session_id=tab,
        event=event, **{CLOSE_UNKNOWN_FIELD: ""},
    )


def _run_close(
    ledger: Path, args: argparse.Namespace, *, extra_fields: dict[str, Any] | None = None,
    expect_status: str | None = None, before_close=None, list_timeout: float | None = None,
) -> dict[str, Any]:
    validate_slug(args.slug)
    dispatch = _close_target(load_dispatches(ledger), args)
    session_id = dispatch.tab_session_id
    if not session_id or session_id != session_id.strip():
        raise ValueError(f"{args.slug} has no usable tab_session_id in the ledger")
    if dispatch.closed:
        return _already_closed(dispatch)

    list_tabs = partial(_live_tabs, timeout=list_timeout) if list_timeout is not None else _live_tabs
    tabs, live_ids = list_tabs()
    listed = session_id in live_ids
    # 接続先と呼び出し元の確かめは、対象のタブが一覧に載っているかで分ける前に行う (SK-r1-02)。
    # 別プロファイルに同じレイアウトを復元した一覧には、台帳のタブが載っていることがある。
    if problem := _registry_problem(live_ids):
        raise ValueError(f"{'not closing the tab' if listed else 'not writing a tab-gone close'}: {problem}")
    if not listed:
        kwargs = {"list_ids": lambda: list_tabs()[1]} if list_timeout is not None else {}
        live_ids |= _recheck_tab_session_ids(live_ids, refusal="not writing a tab-gone close", **kwargs)
        if session_id in live_ids:
            raise ValueError("not writing a tab-gone close: the tab appeared in the second listing; rerun close")

    reason = "close-tab" if listed else "tab-gone"
    tab_closed = False
    sibling_tabs: set[str] = set()
    unknown_error: _CloseUnknownError | None = None
    try:
        # 持ち主の最後の確かめから close-tab の要求と closed の追記までを、鍵を持ったまま続けて行う。
        # 鍵は append・update と同じなので、その間に別の便がこのタブへ引き継がれない (SK-r1-04)。
        with _bind_lock(ledger):
            original = ledger.read_bytes()
            loaded = load_result(ledger)
            dispatches = loaded.dispatches
            dispatch = _close_target(dispatches, args, tab_session_id=session_id)
            if dispatch.closed:
                return _already_closed(dispatch)
            if expect_status is not None and dispatch.status != expect_status:
                # 監視が観測した状態から変わっている。要求も追記もしない (SK-r3-07)
                raise LedgerStateChanged(
                    f"{dispatch.slug} is now {dispatch.status!r}, not {expect_status!r} as it was when observed; "
                    "not closing it"
                )
            if not listed and before_close is not None and not before_close(dispatch, listed):
                raise LedgerStateChanged("閉じる直前の確かめで止まりました")
            close_error = None
            clear_mark = session_id in loaded.pending_close
            if listed:
                # 前の閉鎖要求の結果が分からないタブへ、続けて要求を出さない (SK-r2-03)
                _refuse_if_close_unknown(loaded.pending_close, session_id)
                _check_close_tab(dispatches, _role_rows(original), dispatch, session_id, tabs)
                if before_close is not None and any(
                    d.status not in INACTIVE_STATUSES and d.get("parent_session_id") == session_id
                    for d in dispatches
                ):
                    raise LedgerStateChanged("開いている便の親のため閉じません")
                # 要求を送る前に、タブの保留を台帳へ独立の 1 行で保存して読み戻す。保存できなければ要求しない。
                # 送ったあとの時間切れ・記録の誤りでは、この保留が「結果が分からない」を残す (SK-r3-05)
                _record_pending_close(ledger, dispatch, session_id, loaded)
                clear_mark = True
                if before_close is not None:
                    permitted = False
                    try:
                        permitted = before_close(dispatch, listed)
                    finally:
                        if not permitted:
                            # まだ要求を出していない。この試みの保留だけを鍵の中で解く。
                            _write_line(ledger, {
                                "ts": local_timestamp(), "slug": dispatch.slug, "spawn_ts": dispatch.spawn_ts,
                                "tab_session_id": session_id, "event": "close-tab-cancelled",
                                CLOSE_UNKNOWN_FIELD: "",
                            })
                    if not permitted:
                        raise LedgerStateChanged("閉じる直前の確かめで止まりました")
                timed_out = False
                try:
                    response = _mycmux_json(
                        "mycmux close-tab", "close-tab", "--session", session_id, timeout=_CLOSE_TAB_TIMEOUT,
                        **({"hidden": True} if before_close is not None else {}),
                    )
                    # The CLI can exit 0 when mycmux still requires close confirmation.
                    if not isinstance(response, dict) or response.get("closed") is not True:
                        effect = response.get("effect") if isinstance(response, dict) else None
                        detail = " (needs_confirmation)" if effect == "needs_confirmation" else ""
                        raise ValueError(f"mycmux close-tab did not confirm closure{detail}")
                    tab_closed = True
                except _MycmuxTimeout as exc:
                    close_error, timed_out = exc, True
                except ValueError as exc:
                    close_error = exc
                try:
                    # 鍵を使わない書き手 (古い監視など) が、要求の間に書いたかもしれない
                    original = ledger.read_bytes()
                    dispatches = load_dispatches(ledger)
                    dispatch = _close_target(dispatches, args, tab_session_id=session_id)
                except (OSError, ValueError) as exc:
                    if timed_out:
                        raise _CloseUnknownError(
                            f"{close_error}; the tab may still close; the ledger could not be read afterwards ({exc}). "
                            f"{_close_unknown_message([dispatch], session_id)}"
                        ) from close_error
                    raise
                if dispatch.closed:
                    if not timed_out:
                        try:  # 結果が確定した要求の保留は解く。解けなければ印を残す (安全側)
                            _clear_pending_close(ledger, dispatch, session_id, event="close-tab-settled")
                        except (OSError, ValueError):
                            pass
                    return _already_closed(dispatch, tab_closed=tab_closed, close_error=close_error)
                if timed_out:
                    # 要求は出したが、結果が分からない。保留は送る前に保存済み (結果が分からないまま残す)
                    raise _CloseUnknownError(
                        f"{close_error}; the tab may still close. {_close_unknown_message([dispatch], session_id)}"
                    ) from close_error
                if close_error is not None:
                    # 応答があって閉じていない (確定した失敗)。保留は解く。解けなければ、その旨を添えて印を残す
                    try:
                        _clear_pending_close(ledger, dispatch, session_id, event="close-tab-failed")
                    except (OSError, ValueError) as exc:
                        raise ValueError(
                            f"{close_error}; the pending mark for the tab could not be cleared ({exc}); the tab stays "
                            "blocked until the mark is cleared by hand"
                        ) from close_error
                    raise close_error
            else:
                sibling_tabs = _listed_open_tabs_by_slug(dispatches, live_ids).get(dispatch.slug, set())
            written = {
                **(extra_fields or {}),
                **_closed_row(_closure_summary(dispatch), timestamp=local_timestamp(), reason=reason),
            }
            if clear_mark:
                # 閉じた (確定の応答)・不在を 2 回の一覧で確かめた、のどちらでも、この closed の行で保留を解く
                written[CLOSE_UNKNOWN_FIELD] = ""
            _append_closed_rows(ledger, original, [written])
    except (OSError, ValueError) as exc:
        if tab_closed:
            prefix = "close-tab succeeded"
            if not isinstance(exc, _AppendVerificationError):
                prefix += " but the ledger update failed"
            raise _CloseAfterTabError(f"{prefix}: {exc}") from exc
        raise
    result = {**written, "wrote": True, "tab_closed": tab_closed}
    if sibling_tabs:
        result["warning"] = (
            f"Other open tabs of {dispatch.slug} remain listed ({', '.join(sorted(sibling_tabs))}); "
            "readers that group by slug may show the entire slug as closed."
        )
    return result


def _needs_review(candidate: dict[str, Any]) -> bool:
    return bool(
        candidate["status"] in DONE_STATUSES
        or (candidate["status"] in ACTIVE_STATUSES | {STATUS_LOST}
            and (candidate["done_file_exists"] is True or candidate.get("done_file_unverified") is True))
    )


def _candidate_fingerprint(candidates: Iterable[dict[str, Any]]) -> str:
    """下見の候補の照合値: slug・spawn_ts・タブ ID・要検収の状態の並びの sha256 (SK-r1-05)。

    適用はこの値が今の候補と同じときだけ進む。件数が同じでも候補が入れ替わっていれば変わる。
    """
    entries = sorted(
        ([c["slug"], c["spawn_ts"], c["tab_session_id"], _needs_review(c)] for c in candidates),
        key=lambda entry: json.dumps(entry, ensure_ascii=True),
    )
    body = json.dumps(entries, ensure_ascii=True, separators=(",", ":"))
    return hashlib.sha256(body.encode("ascii")).hexdigest()


def _classify_for_reconcile(
    dispatches: list[Dispatch], live_ids: set[str],
) -> tuple[list[dict[str, Any]], dict[str, int]]:
    newest = _newest_open_by_slug(dispatches)
    listed_by_slug = _listed_open_tabs_by_slug(dispatches, live_ids)
    candidates: list[dict[str, Any]] = []
    counts = {"listed": 0, "no_tab_session_id": 0, "superseded": 0, "sibling_alive": 0}
    for dispatch in dispatches:
        if dispatch.closed:
            continue
        session_id = dispatch.tab_session_id
        if not session_id or session_id != session_id.strip():
            counts["no_tab_session_id"] += 1
        elif session_id in live_ids:
            counts["listed"] += 1
        elif newest[dispatch.slug] is not dispatch:
            counts["superseded"] += 1
        elif dispatch.slug in listed_by_slug:
            counts["sibling_alive"] += 1
        else:
            candidates.append(_closure_summary(dispatch))
    return candidates, counts


def _run_reconcile(
    ledger: Path, *, apply: bool, max_candidates: int = MAX_RECONCILE_CANDIDATES,
    expect_candidates: int | None = None, allow_needs_review: bool = False,
    expect_fingerprint: str | None = None,
) -> dict[str, Any]:
    if apply and (expect_candidates is None or expect_candidates < 0):
        raise ValueError("reconcile --apply requires --expect-candidates <non-negative candidate_count from the dry run>")
    if apply and not expect_fingerprint:
        raise ValueError("reconcile --apply requires --expect-fingerprint <candidates_fingerprint from the dry run>")
    original = ledger.read_bytes() if apply else None
    live_ids = _live_tab_session_ids()
    if apply:
        live_ids |= _recheck_tab_session_ids(live_ids, refusal="not applying")
    problem = _registry_problem(live_ids) if not apply else None
    checked_at = local_timestamp()

    with (_bind_lock(ledger) if apply else nullcontext()):
        loaded = load_result(ledger)
        candidates, counts = _classify_for_reconcile(loaded.dispatches, live_ids)
        listed_count = counts["listed"]
        no_tab_session_id_count = counts["no_tab_session_id"]
        superseded_count = counts["superseded"]
        sibling_alive_count = counts["sibling_alive"]
        needs_review_count = sum(_needs_review(candidate) for candidate in candidates)
        fingerprint = _candidate_fingerprint(candidates)

        if apply and len(candidates) != expect_candidates:
            raise ValueError(f"not applying: candidate count changed (expected {expect_candidates}, found "
                             f"{len(candidates)}); rerun the dry run")
        if apply and fingerprint != expect_fingerprint:
            raise ValueError("not applying: candidates changed since the dry run (same count, different "
                             "runs or review state); rerun the dry run and review it again")
        if apply and needs_review_count and not allow_needs_review:
            raise ValueError(f"not applying: {needs_review_count} candidate(s) need review; verify them before "
                             "retrying with --allow-needs-review")

        written_count = 0
        backup_path = None
        if original is not None and candidates:
            if len(candidates) > max_candidates:
                raise ValueError(f"not applying: {len(candidates)} candidates exceed --max-candidates {max_candidates}; "
                                 "check the dry run first")
            # Do not use both listings as evidence about a run added while we were observing.
            if ledger.read_bytes() != original:
                raise ValueError("ledger changed while listing tabs; rerun reconcile")
            rows = [
                {**_closed_row(candidate, timestamp=checked_at, reason="tab-gone-reconcile"), "checked_at": checked_at,
                 # 2 回の一覧でタブの不在を確かめた closed の行は、そのタブの閉鎖要求の保留も解く (SK-r3-03)
                 **({CLOSE_UNKNOWN_FIELD: ""} if candidate["tab_session_id"] in loaded.pending_close else {})}
                for candidate in candidates
            ]
            # 控えの名前は実行した日時にする。BACKUP_SUFFIX (.bak-260813) は repair 用の固定の印で、日付に見えて紛らわしい
            backup = ledger.with_name(f"{ledger.name}.bak-{datetime.now():%y%m%d-%H%M%S}-reconcile")
            with backup.open("xb") as stream:
                stream.write(original)
            try:
                _append_closed_rows(ledger, original, rows)
            except (OSError, ValueError) as exc:
                raise ValueError(f"{exc}; ledger backup: {backup}") from exc
            written_count = len(rows)
            backup_path = str(backup)

    return {
        "dry_run": not apply,
        "checked_at": checked_at,
        "registry_problem": problem,
        "max_candidates": max_candidates,
        "observed_tab_count": len(live_ids),
        "candidate_count": len(candidates),
        "candidates_fingerprint": fingerprint,
        "needs_review_count": needs_review_count,
        "listed_count": listed_count,
        "no_tab_session_id_count": no_tab_session_id_count,
        "superseded_count": superseded_count,
        "sibling_alive_count": sibling_alive_count,
        "written_count": written_count,
        "backup_path": backup_path,
        "candidates": candidates,
    }


# --- CLI ----------------------------------------------------------------------


def resolve_ledger_path(explicit: str | None = None) -> Path:
    """台帳の場所: 引数 (--ledger) → 環境変数 DISPATCH_LEDGER → 既定の場所。

    未指定 (None) と、空の指定は別。明示した空の引数や、空のまま置かれた環境変数は、既定の台帳に
    化けさせず、操作の前に誤りで止める (SK-r2-08)。
    """
    if explicit is not None:
        if not str(explicit).strip():
            raise ValueError("--ledger is empty; give the ledger path or leave --ledger out")
        return Path(explicit).expanduser()
    from_env = os.environ.get("DISPATCH_LEDGER")
    if from_env is not None:
        if not from_env.strip():
            raise ValueError("DISPATCH_LEDGER is set but empty; unset it or point it at the ledger")
        return Path(from_env).expanduser()
    return Path(DEFAULT_LEDGER).expanduser()


def _parse_set(values: list[str] | None) -> dict[str, Any]:
    fields: dict[str, Any] = {}
    for item in values or []:
        if "=" not in item:
            raise SystemExit(f"--set は key=value 形式です: {item!r}")
        key, _, value = item.partition("=")
        fields[key.strip()] = value
    return fields


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--ledger", default=None,
        help="台帳。省略時は環境変数 DISPATCH_LEDGER (監視と同じ)、それも無ければ既定の場所")
    sub = parser.add_subparsers(dest="command", required=True)

    append_cmd = sub.add_parser("append", help="新規 dispatch 行を追記")
    append_cmd.add_argument("--slug", required=True)
    append_cmd.add_argument("--status", default=STATUS_OPEN)
    append_cmd.add_argument("--json", dest="json_blob", help="追加フィールドの JSON オブジェクト")
    append_cmd.add_argument("--set", action="append", dest="set_values")

    update_cmd = sub.add_parser("update", help="既存 dispatch へ差分行を追記")
    update_cmd.add_argument("--slug", required=True)
    update_cmd.add_argument("--spawn-ts")
    update_cmd.add_argument("--tab-session-id")
    update_cmd.add_argument("--status")
    update_cmd.add_argument("--set", action="append", dest="set_values")

    bind_cmd = sub.add_parser("bind", help="便にゴール ID と会話 ID を記録")
    bind_cmd.add_argument("--slug", required=True)
    selector = bind_cmd.add_mutually_exclusive_group(required=True)
    selector.add_argument("--tab-session-id")
    selector.add_argument("--spawn-ts")
    bind_cmd.add_argument("--goal-id")
    bind_cmd.add_argument("--deliverable", action="append", default=[])
    session = bind_cmd.add_mutually_exclusive_group()
    session.add_argument("--agent-session-id")
    session.add_argument("--find-session", action="store_true")
    bind_cmd.add_argument("--replace", action="store_true")
    bind_cmd.add_argument("--dry-run", action="store_true")

    close_cmd = sub.add_parser("close", help="席を閉じて台帳に closed を追記")
    close_cmd.add_argument("--slug", required=True)
    close_selector = close_cmd.add_mutually_exclusive_group(required=True)
    close_selector.add_argument("--tab-session-id")
    close_selector.add_argument("--spawn-ts", help="slug の便が 1 本の場合のみ指定可")

    reconcile_cmd = sub.add_parser("reconcile", help="mycmux 一覧から消えた席を確認")
    reconcile_cmd.add_argument("--apply", action="store_true", help="控えを取って closed を追記")
    reconcile_cmd.add_argument("--expect-candidates", type=int,
                               help="下見の candidate_count (適用時に必須)")
    reconcile_cmd.add_argument("--expect-fingerprint",
                               help="下見の candidates_fingerprint (適用時に必須。候補が入れ替わっていれば止まる)")
    reconcile_cmd.add_argument("--allow-needs-review", action="store_true",
                               help="要検収の便を適用対象に含める")
    reconcile_cmd.add_argument("--max-candidates", type=int, default=MAX_RECONCILE_CANDIDATES,
                               help="--apply で閉じてよい候補の上限 (既定 20。超えたら書かない)")

    repair_cmd = sub.add_parser("repair", help="台帳の修復 (バックアップ必須)")
    repair_cmd.add_argument("--dry-run", action="store_true")

    list_cmd = sub.add_parser("list", help="dispatch 一覧 (JSON)")
    list_cmd.add_argument("--all", action="store_true", help="クローズ済みも表示")
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    try:
        ledger = resolve_ledger_path(args.ledger)
    except ValueError as exc:
        print(str(exc), file=sys.stderr)
        return 2
    if args.command == "append":
        record: dict[str, Any] = {}
        if args.json_blob:
            parsed = json.loads(args.json_blob)
            if not isinstance(parsed, dict):
                print("--json は JSON オブジェクトを渡してください", file=sys.stderr)
                return 2
            record.update(parsed)
        record.update(_parse_set(args.set_values))
        record["slug"] = args.slug
        record["status"] = args.status
        try:
            written = append_record(ledger, record)
        except ValueError as exc:
            print(str(exc), file=sys.stderr)
            return 2
        print(json.dumps(written, ensure_ascii=False))
        return 0
    if args.command == "update":
        try:
            written = update_record(
                ledger,
                slug=args.slug,
                spawn_ts=args.spawn_ts,
                tab_session_id=args.tab_session_id,
                status=args.status,
                **_parse_set(args.set_values),
            )
        except ValueError as exc:
            print(str(exc), file=sys.stderr)
            return 2
        print(json.dumps(written, ensure_ascii=False))
        return 0
    if args.command == "bind":
        return _run_bind(ledger, args)
    if args.command in {"close", "reconcile"}:
        try:
            if args.command == "close":
                result = _run_close(ledger, args)
            else:
                result = _run_reconcile(
                    ledger, apply=args.apply, max_candidates=args.max_candidates,
                    expect_candidates=args.expect_candidates, allow_needs_review=args.allow_needs_review,
                    expect_fingerprint=args.expect_fingerprint,
                )
        except (OSError, ValueError) as exc:
            error: dict[str, Any] = {"error": str(exc)}
            if args.command == "close":
                error["tab_closed"] = isinstance(exc, _CloseAfterTabError)
                if isinstance(exc, _CloseUnknownError):
                    error["close_result"] = "unknown"
            print(json.dumps(error, ensure_ascii=False), file=sys.stderr)
            return 2
        print(json.dumps(result, ensure_ascii=False, indent=2 if args.command == "reconcile" else None))
        return 0
    if args.command == "repair":
        try:
            stats = repair(ledger, dry_run=args.dry_run)
        except (OSError, ValueError) as exc:
            print(str(exc), file=sys.stderr)
            return 2
        print(json.dumps(stats.as_dict(), ensure_ascii=False, indent=2))
        return 0
    if args.command == "list":
        rows = [
            {
                "dispatch_id": d.dispatch_id,
                "slug": d.slug,
                "spawn_ts": d.spawn_ts,
                "status": d.status,
                "tab_session_id": d.tab_session_id,
                "claude_session_id": d.get("claude_session_id"),
                "goal_id": d.get("goal_id"),
                "agent_session_id": d.get("agent_session_id"),
                "cwd": d.get("cwd"),
                "dir": d.get("dir"),
            }
            for d in load_dispatches(ledger)
            if args.all or not d.closed
        ]
        print(json.dumps(rows, ensure_ascii=False, indent=2))
        return 0
    return 2


if __name__ == "__main__":
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if reconfigure is not None:
            reconfigure(encoding="utf-8", errors="replace")
    raise SystemExit(main())
