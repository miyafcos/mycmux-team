"""dispatch_ledger.py — session-dispatch 台帳の唯一の読み書き経路 (B1).

台帳 = `~/.claude/dispatch/ledger.jsonl` (append-only / 1行1オブジェクト)。

設計の要点:
- 書き込みは必ず `append_record` / `update_record` を通す。snake キーのみ・`json.dumps`
  経由 (生バックスラッシュ混入の根絶)・`ensure_ascii=True` (cp932 環境での破損回避)。
- slug は `YYMMDD-<名前>` 形式必須。日付なし slug は別日に再利用され、旧 dispatch の
  tab_session_id へ close-tab / send を撃つ事故の温床になるため拒否する。
- 読み込みは **slug 後勝ちシャローマージを行わない**。dispatch の同一性は
  `(slug, tab_session_id)` で決まり、マージは同一 dispatch 内の行だけに閉じる。
  tab_session_id を持たない差分行 (status 更新等) は、同じ slug の直近 dispatch へ付く。
- 読み込みは camel/snake 両対応 (過去行の互換)。書き込みは snake のみ。
"""

from __future__ import annotations

import argparse
import errno
import json
import ntpath
import os
import posixpath
import re
import subprocess
import sys
import time
from contextlib import contextmanager, nullcontext
from dataclasses import dataclass, field
from datetime import datetime
from functools import partial
from math import ceil
from pathlib import Path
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


@dataclass
class LoadResult:
    dispatches: list[Dispatch] = field(default_factory=list)
    orphan_rows: list[dict[str, Any]] = field(default_factory=list)
    unparsable_lines: list[int] = field(default_factory=list)


def _iter_raw_lines(path: Path) -> Iterable[tuple[int, str]]:
    if not path.is_file():
        return []
    text = path.read_text(encoding="utf-8-sig", errors="replace")
    return [(i, line) for i, line in enumerate(text.splitlines(), 1) if line.strip()]


def load_result(path: Path | str = DEFAULT_LEDGER) -> LoadResult:
    """台帳を dispatch 単位で読む (後勝ちシャローマージなし)."""
    path = Path(path)
    result = LoadResult()
    by_tab: dict[tuple[str, str], Dispatch] = {}
    by_spawn: dict[tuple[str, str], Dispatch] = {}
    latest_for_slug: dict[str, Dispatch] = {}

    for lineno, raw in _iter_raw_lines(path):
        try:
            record = json.loads(raw)
        except (json.JSONDecodeError, TypeError):
            result.unparsable_lines.append(lineno)
            continue
        if not isinstance(record, dict):
            result.unparsable_lines.append(lineno)
            continue
        record = normalize_record(record)
        slug = record.get("slug")
        if not isinstance(slug, str) or not slug:
            result.orphan_rows.append(record)
            continue

        tab_session_id = record.get("tab_session_id")
        tab_session_id = tab_session_id if isinstance(tab_session_id, str) and tab_session_id else None
        spawn_ts = record.get("spawn_ts")
        spawn_ts = spawn_ts if isinstance(spawn_ts, str) and spawn_ts else None
        row_ts = str(record.get("ts") or record.get("dispatched_at") or "")

        target: Dispatch | None = None
        if tab_session_id is not None:
            target = by_tab.get((slug, tab_session_id))
        if target is None and spawn_ts is not None:
            target = by_spawn.get((slug, spawn_ts))
        # identity を何も名乗らない差分行 (status 更新等) だけが直近 dispatch へ付く。
        # tab_session_id / spawn_ts を名乗って不一致なら、それは別 dispatch。
        if target is None and tab_session_id is None and spawn_ts is None:
            target = latest_for_slug.get(slug)
        if target is None:
            target = Dispatch(
                slug=slug,
                spawn_ts=spawn_ts or row_ts,
                tab_session_id=tab_session_id,
            )
            result.dispatches.append(target)
            by_spawn[(slug, target.spawn_ts)] = target
            if tab_session_id is not None:
                by_tab[(slug, tab_session_id)] = target
        elif tab_session_id is not None and target.tab_session_id is None:
            # 後から spawn 応答が追記された (identity の初回確定)
            target.tab_session_id = tab_session_id
            by_tab[(slug, tab_session_id)] = target

        target.rows.append(record)
        target.data.update(record)
        # spawn_ts は最初の行の ts で固定する (差分行の ts で上書きしない)
        target.data["spawn_ts"] = target.spawn_ts
        latest_for_slug[slug] = target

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


def _write_line(path: Path, record: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    line = json.dumps(record, ensure_ascii=True, sort_keys=False)
    with path.open("a", encoding="ascii", newline="\n") as stream:
        stream.write(line + "\n")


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
    実害が出た (本物の便は open のまま見張りに lost にされ、幽霊の便だけが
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


def update_record(
    path: Path | str,
    *,
    slug: str,
    spawn_ts: str | None = None,
    tab_session_id: str | None = None,
    status: str | None = None,
    ledger_ts: str | None = None,
    **fields: Any,
) -> dict[str, Any]:
    """既存 dispatch への差分行を追記する (slug + spawn_ts で対象を特定)."""
    validate_slug(slug)
    validate_status(status)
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
    _write_line(Path(path), record)
    return record


# --- bind ---------------------------------------------------------------------


_MYCMUX_TIMEOUT = 45
_BIND_LOCK_TIMEOUT = 10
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


def resolve_agent_cli() -> Path:
    import os
    import sys
    explicit = os.environ.get("MYCMUX_AGENT_CLI")
    candidates = [Path(explicit).expanduser()] if explicit else []
    candidates.append(Path.home() / ".mycmux" / "bin" / "mycmux_agent_cli.py")
    candidates.extend(parent / "scripts" / "mycmux_agent_cli.py"
                      for parent in Path(__file__).resolve().parents)
    for candidate in candidates:
        if candidate.is_file():
            return candidate
    raise ValueError("mycmux agent CLI not found. Install the bundled CLI first.")


def _mycmux_tabs() -> tuple[list[dict[str, Any]], str]:
    fixture = os.environ.get("DISPATCH_BIND_PANES_JSON")
    cli = None if fixture else resolve_agent_cli()
    source = f"mycmux panes ({fixture or cli})"
    try:
        if fixture:
            output = Path(fixture).read_text(encoding="utf-8-sig")
        else:
            result = subprocess.run(
                [sys.executable, "-X", "utf8", str(cli), "panes", "--all"],
                check=True, capture_output=True, encoding="utf-8", timeout=_MYCMUX_TIMEOUT,
            )
            output = result.stdout
        response = json.loads(output)
    except subprocess.TimeoutExpired as exc:
        raise ValueError(f"{source} timed out after {_MYCMUX_TIMEOUT} seconds") from exc
    except subprocess.CalledProcessError as exc:
        raise ValueError(f"{source} failed with exit code {exc.returncode}") from exc
    except OSError as exc:
        raise ValueError(f"could not read {source} ({type(exc).__name__})") from exc
    except (ValueError, RecursionError) as exc:
        raise ValueError(f"{source} returned invalid JSON") from exc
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


def _conversation_ids(dispatch: Dispatch, *, include_resumes: bool = True) -> set[str]:
    fields = _CONVERSATION_ID_FIELDS + _RESUME_ID_FIELDS if include_resumes else _CONVERSATION_ID_FIELDS
    return {sid for key in fields
            if (sid := _session_uuid(dispatch.get(key))) is not None}


def _recorded_session_id(dispatch: Dispatch) -> str | None:
    if sid := _session_uuid(dispatch.get("agent_session_id")):
        return sid
    ids = _conversation_ids(dispatch)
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
                if (overlap is not None or cwd is None or other_kind not in (None, search.kind)
                        or not _same_cwd(other.get("cwd"), cwd)
                        or _conversation_ids(other, include_resumes=False)):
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


@contextmanager
def _bind_lock(ledger: Path) -> Iterator[None]:
    """Serialize bind commits on the same ledger without a sidecar file."""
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

        deadline = time.monotonic() + _BIND_LOCK_TIMEOUT
        while True:
            try:
                acquire()
                break
            except OSError as exc:
                if exc.errno not in (errno.EACCES, errno.EAGAIN, errno.EDEADLK):
                    raise
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise ValueError(
                        f"timed out waiting for the ledger bind lock after {_BIND_LOCK_TIMEOUT} seconds"
                    ) from exc
                time.sleep(min(0.05, remaining))
        try:
            yield
        finally:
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
            if recorded is None and not _conversation_ids(original):
                try:
                    search = _search_session(original)
                except _InferenceTooEarly:
                    raise
                except (OSError, ValueError, OverflowError) as exc:
                    discovery_error = str(exc)

        with nullcontext() if args.dry_run else _bind_lock(ledger):
            dispatches = load_dispatches(ledger)
            target = _bind_target(ledger, args, dispatches)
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
                elif _conversation_ids(target):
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
    """台帳を正規化する (camel→snake / 連結行分割 / エスケープ復元 / slug 日付付与)."""
    path = Path(path)
    stats = RepairStats()
    if not path.is_file():
        return stats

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


# --- CLI ----------------------------------------------------------------------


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
    parser.add_argument("--ledger", default=str(DEFAULT_LEDGER))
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

    repair_cmd = sub.add_parser("repair", help="台帳の修復 (バックアップ必須)")
    repair_cmd.add_argument("--dry-run", action="store_true")

    list_cmd = sub.add_parser("list", help="dispatch 一覧 (JSON)")
    list_cmd.add_argument("--all", action="store_true", help="クローズ済みも表示")
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    ledger = Path(args.ledger)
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
    if args.command == "repair":
        stats = repair(ledger, dry_run=args.dry_run)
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
