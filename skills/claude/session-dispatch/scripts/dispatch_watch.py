"""Watch one session dispatch and verify its declared machine gate (B3).

fail-closed の原則:
- close-tab は「この dispatch の行に spawn 応答由来として記録された tab_session_id」だけに撃つ。
  slug 後勝ちマージで別日の同名 dispatch から引き継いだ値は使わない (台帳の読みは dispatch_ledger)。
- 自動の閉じは、台帳の `close` と同じ道 (dispatch_ledger.close_run: 持ち主・母艦・自分の席・接続先の
  確かめ・鍵・応答の確かめ) だけを通る。閉じたあと台帳に入ってから成功の判定 (DONE-VERIFIED-CLOSED) を書く。
- 台帳上すでにクローズ済み集合の dispatch には一切操作しない。
- 同じ slug に active な dispatch が複数あるときは撃たずに CONFIG-ERROR で止まる (--spawn-ts で特定)。
- RUNNING / STALL 判定は pin 済み子セッションログ 1 本だけを見る (dispatch_status.dispatch_activity)。
"""

from __future__ import annotations

import argparse
import locale
from contextlib import nullcontext
import os
import re
import subprocess
import sys
import time
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path

import dispatch_ledger
from dispatch_ledger import Dispatch, find_dispatches, load_dispatches
from dispatch_status import dispatch_activity

DEFAULT_LEDGER = dispatch_ledger.DEFAULT_LEDGER
# 自動の閉じは dispatch_ledger.close_run を通る (CLI の場所はそちらで決まる)。この定数は互換のために残す

def resolve_agent_cli() -> Path:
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
    print("mycmux agent CLI not found. From the mycmux checkout run: "
          "python scripts/install_claude_skills.py install", file=sys.stderr)
    raise SystemExit(7)

CLOSE_CLI = resolve_agent_cli()
HEADING_RE = re.compile(r"^##\s+自動検収")


@dataclass
class CommandResult:
    command: str
    exit_code: int | str
    output: str = ""

    @property
    def passed(self) -> bool:
        return self.exit_code == 0


@dataclass
class Gate:
    commands: list[str]
    auto_close: bool = False


def local_timestamp() -> str:
    return datetime.now().isoformat(timespec="seconds")


def select_dispatch(
    ledger: Path, slug: str, spawn_ts: str | None = None
) -> tuple[Dispatch | None, str]:
    """撃ってよい dispatch を1件だけ確定する (曖昧なら撃たない)."""
    matches = find_dispatches(load_dispatches(ledger), slug, spawn_ts)
    if not matches:
        return None, f"slug is missing from ledger: {slug}"
    active = [dispatch for dispatch in matches if dispatch.status not in dispatch_ledger.INACTIVE_STATUSES]
    if not active:
        statuses = ", ".join(sorted({dispatch.status for dispatch in matches}))
        return None, f"dispatch is already closed (status={statuses}): {slug}"
    if len(active) > 1:
        spawn_list = ", ".join(dispatch.spawn_ts for dispatch in active)
        return None, (
            f"multiple active dispatches share this slug: {slug} "
            f"(spawn_ts: {spawn_list}) — pass --spawn-ts"
        )
    return active[0], ""


def parse_gate(spec_path: Path) -> Gate | None:
    return parse_gate_text(spec_path.read_text(encoding="utf-8-sig"))


def parse_gate_text(text: str) -> Gate | None:
    lines = text.splitlines()
    start = next((i for i, line in enumerate(lines) if HEADING_RE.match(line)), None)
    if start is None:
        return None
    end = len(lines)
    for i in range(start + 1, len(lines)):
        if lines[i].startswith("## "):
            end = i
            break
    section = lines[start + 1 : end]
    auto_close = False
    for line in section:
        match = re.match(r"^\s*auto_close:\s*(true|false)\s*$", line, re.I)
        if match:
            auto_close = match.group(1).lower() == "true"
    fence_start = next(
        (i for i, line in enumerate(section) if line.strip() == "```verify"), None
    )
    if fence_start is None:
        return None
    commands: list[str] = []
    for line in section[fence_start + 1 :]:
        if line.strip() == "```":
            break
        command = line.strip()
        if command and not command.startswith("#"):
            commands.append(command)
    return Gate(commands, auto_close) if commands else None


def run_gate(gate: Gate, cwd: Path, *, runner=None) -> list[CommandResult]:
    results: list[CommandResult] = []
    output_encoding = locale.getpreferredencoding(False)
    for command in gate.commands:
        try:
            proc = (runner or subprocess.run)(
                ["powershell", "-NoProfile", "-Command", command],
                cwd=cwd,
                capture_output=True,
                text=True,
                encoding=output_encoding,
                errors="replace",
                timeout=120,
                check=False,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
            output = (proc.stdout or "") + (proc.stderr or "")
            results.append(CommandResult(command, proc.returncode, output))
        except subprocess.TimeoutExpired as exc:
            stdout = (
                (exc.stdout or b"").decode(output_encoding, "replace")
                if isinstance(exc.stdout, bytes)
                else (exc.stdout or "")
            )
            stderr = (
                (exc.stderr or b"").decode(output_encoding, "replace")
                if isinstance(exc.stderr, bytes)
                else (exc.stderr or "")
            )
            results.append(CommandResult(command, "TIMEOUT", stdout + stderr))
        except OSError as exc:
            results.append(CommandResult(command, "ERROR", str(exc)))
    return results


def current_run(ledger: Path, record: Dispatch) -> Dispatch | None:
    """この便の今の行 (台帳を読み直す)。"""
    current = [d for d in load_dispatches(ledger)
               if d.slug == record.slug and d.spawn_ts == record.spawn_ts
               and d.tab_session_id == record.tab_session_id]
    return current[-1] if current else None


def observed_status(ledger: Path, record: Dispatch) -> str:
    """この便の今の status (台帳を読み直す)。自動の書き込みは「読んだ時の状態が今も同じなら」だけ書く。"""
    current = current_run(ledger, record)
    return current.status if current is not None else record.status


def close_tab(dispatch: Dispatch, ledger: Path, observed: str | None = None, **kwargs) -> dict:
    """この便のタブを、台帳の close と同じ道で閉じて closed の行を追記する (応答の `closed` が真のときだけ成功)。

    持ち主の再確認 (別の便や母艦に引き継がれたタブ・自席・別プロファイルは閉じない)・台帳の鍵・要求の
    時間の上限・応答の確かめは dispatch_ledger の close が行う。検収の結果 (verify) は同じ closed の行に入る。
    observed (監視が観測した状態) が今の状態と違えば、要求も追記もしない (SK-r3-07)。
    """
    return dispatch_ledger.close_run(
        ledger, dispatch.slug, str(dispatch.tab_session_id), extra_fields={"verify": "auto-pass"},
        expect_status=observed, **kwargs,
    )


PENDING_HEADING = "## Pending ledger record"
PENDING_FIELDS = (("slug", "Slug"), ("spawn_ts", "Spawn"), ("tab_session_id", "Tab"), ("ledger", "Ledger"))


def write_verdict(
    path: Path, verdict: str, timestamp: str, results: list[CommandResult],
    pending: dict[str, str] | None = None,
) -> None:
    lines = ["# Dispatch verdict", "", f"- Verdict: {verdict}", f"- Timestamp: {timestamp}"]
    if pending is not None:
        # 反映が済んでいない便の構造のある記録。やり直しはこれと今の対象が全部一致するときだけ進む (SK-r3-09)
        lines.extend(["", PENDING_HEADING, ""])
        lines.extend(f"- {label}: {pending[key]}" for key, label in PENDING_FIELDS)
    if results:
        lines.extend(["", "## Command results"])
    for result in results:
        lines.extend(["", f"- Command: `{result.command}`", f"- Exit code: {result.exit_code}"])
        if not result.passed:
            snippet = result.output[:400].replace("```", "` ` `")
            lines.extend(["- Failure output:", "", "```text", snippet, "```"])
    write_verdict_text(path, "\n".join(lines) + "\n")


def write_verdict_text(path: Path, text: str) -> None:
    if path.name == "VERDICT.md":
        # 3b の判定は、読み手が開いている場合も従来と同じ書き方で更新する。
        path.write_text(text, encoding="utf-8")
    else:
        from relay_box import atomic_text
        atomic_text(path, text)


def finish(
    dispatch: Dispatch,
    dispatch_dir: Path,
    ledger: Path,
    label: str,
    exit_code: int,
    results: list[CommandResult] | None = None,
    ledger_fields: dict[str, object] | None = None,
    *,
    expect_status: str | None = None,
    verdict_path: Path | None = None,
) -> int:
    timestamp = local_timestamp()
    write_verdict(verdict_path or dispatch_dir / "VERDICT.md", label, timestamp, results or [])
    if ledger_fields is not None:
        fields = dict(ledger_fields)
        status = fields.pop("status", None)
        try:
            dispatch_ledger.update_record(
                ledger,
                slug=dispatch.slug,
                spawn_ts=dispatch.spawn_ts,
                tab_session_id=dispatch.tab_session_id,
                status=str(status) if status is not None else None,
                ledger_ts=timestamp,
                expect_status=expect_status,
                **fields,
            )
        except dispatch_ledger.LedgerStateChanged as exc:
            print(f"LEDGER-STATE-CHANGED: {exc}", flush=True)
        except ValueError as exc:
            print(f"LEDGER-WRITE-SKIPPED: {exc}", flush=True)
    print(f"VERDICT {label}", flush=True)
    return exit_code


def _short(error: object) -> str:
    return str(error)[:400].replace("\r", " ").replace("\n", " ")


def close_and_finish(
    record: Dispatch, dispatch_dir: Path, ledger: Path, slug: str,
    results: list[CommandResult], observed: str, *, verdict_path: Path | None = None,
    before_close=None, check_context=None,
) -> int:
    """機械検収が通った便を台帳の close の道で閉じる。台帳に入ってから DONE-VERIFIED-CLOSED を書く。"""
    def finish_here(label, code, fields=None, **kwargs):
        return finish(record, dispatch_dir, ledger, label, code, results, fields,
                      verdict_path=verdict_path, **kwargs)

    try:
        with (check_context() if check_context else nullcontext()):
            if before_close is None:
                reply = close_tab(record, ledger, observed)
            else:
                reply = close_tab(record, ledger, observed, spawn_ts=record.spawn_ts,
                                  before_close=before_close, list_timeout=10)
    except dispatch_ledger.CloseAfterTabError as exc:
        # タブは閉じたが、台帳への反映が成り立たなかった。成功の判定は書かず、反映だけをやり直せるようにする。
        # どの便の反映かを構造のある形で残す (やり直しは、この記録と今の対象が全部一致するときだけ進む)
        label = (
            f"TAB-CLOSED-LEDGER-PENDING slug={slug} (the tab is closed but the ledger update did not "
            f"complete: {_short(exc)}) -- check the ledger, then run again with --retry-ledger"
        )
        pending = {"slug": record.slug, "spawn_ts": record.spawn_ts,
                   "tab_session_id": str(record.tab_session_id), "ledger": str(ledger)}
        write_verdict(verdict_path or dispatch_dir / "VERDICT.md", label, local_timestamp(), results, pending)
        print(f"VERDICT {label}", flush=True)
        return 4
    except dispatch_ledger.CloseUnknownError as exc:
        # 要求は出したが結果が分からない。台帳には close_unknown_tab が記録済み (再送も引き継ぎも断られる)
        label = f"DONE-VERIFIED-CLOSE-UNKNOWN slug={slug} (close-tab timed out; the tab may still close: {_short(exc)})"
        return finish_here(label, 1)
    except dispatch_ledger.LedgerStateChanged as exc:
        # 検収の間に親が状態を変えた。古い検収結果で閉じない (要求 0・追記 0)。今の状態は親が扱う
        label = (
            f"DONE-VERIFIED-STATE-CHANGED slug={slug} (the run changed while the gate ran; "
            f"no close-tab request, nothing written: {_short(exc)})"
        )
        print(f"LEDGER-STATE-CHANGED: {exc}", flush=True)
        return finish_here(label, 1)
    except (OSError, ValueError) as exc:
        close_error = str(exc) or "close failed"
        label = f"DONE-VERIFIED-CLOSE-FAILED slug={slug} (close-tab FAILED: {_short(close_error)})"
        ledger_row = {
            "status": dispatch_ledger.STATUS_CLOSE_FAILED,
            "verify": "auto-pass",
            "close_error": close_error[:400],
        }
        return finish_here(label, 1, ledger_row, expect_status=observed)
    if reply.get("reason") == "already-closed":
        if reply.get("close_tab_error"):
            # 要求の最中に別の書き手が台帳を closed にした。要求の結果は分からず (保留の行を要求の前に書いてある)、
            # タブが残っているかもしれない。CLOSE-UNKNOWN と同じ扱いにする (SK-r4-06)
            label = (
                f"DONE-VERIFIED-CLOSE-UNKNOWN slug={slug} (someone else closed the ledger entry while the close-tab "
                "request was in flight, and the request did not confirm a closed tab; the tab may still be open "
                "and a pending mark may remain in the ledger: "
                f"{_short(reply['close_tab_error'])})"
            )
            return finish_here(label, 1)
        label = f"DONE-VERIFIED-ALREADY-CLOSED slug={slug} (someone else closed it)"
        return finish_here(label, 0)
    if reply.get("tab_closed") is True:
        return finish_here(f"DONE-VERIFIED-CLOSED slug={slug}", 0)
    if reply.get("reason") == "tab-gone":
        # 一覧に 2 回とも載らず、物理の閉じる要求は出していない。台帳だけを整理した (SK-r3-08)
        label = (
            f"DONE-VERIFIED-TAB-GONE slug={slug} (the tab was absent from two listings; no close-tab request "
            "was sent; only the ledger was tidied)"
        )
        return finish_here(label, 0)
    label = f"DONE-VERIFIED-CLOSE-UNCONFIRMED slug={slug} (the close reply did not confirm a closed tab: {_short(reply)})"
    return finish_here(label, 1)


def _same_file(first: str, second: str) -> bool:
    try:
        return os.path.normcase(os.path.realpath(first)) == os.path.normcase(os.path.realpath(second))
    except (OSError, ValueError):
        return False


def read_pending_record(dispatch_dir: Path, *, verdict_path: Path | None = None) -> dict[str, str] | None:
    """VERDICT.md の「反映が済んでいない便」の記録 (slug・spawn_ts・tab_session_id・台帳) を読む。

    記録が無い・欠けている・判定の行が PENDING でも反映済みでもないときは None。
    """
    try:
        text = (verdict_path or dispatch_dir / "VERDICT.md").read_text(encoding="utf-8")
    except OSError:
        return None
    lines = text.splitlines()
    verdict = next((line[len("- Verdict:"):].strip() for line in lines if line.startswith("- Verdict:")), "")
    if not verdict.startswith(("TAB-CLOSED-LEDGER-PENDING ", "DONE-VERIFIED-CLOSED ")):
        return None
    if PENDING_HEADING not in lines:
        return None
    found: dict[str, str] = {}
    for line in lines[lines.index(PENDING_HEADING) + 1:]:
        if line.startswith("## "):
            break
        for key, label in PENDING_FIELDS:
            if line.startswith(f"- {label}: "):
                found.setdefault(key, line[len(f"- {label}: "):].strip())
    return found if all(found.get(key) for key, _ in PENDING_FIELDS) else None


def rewrite_verdict_after_retry(path: Path, label: str, timestamp: str) -> None:
    """既存の VERDICT.md (機械検収のコマンドと終了値の節) を残し、判定と時刻だけを更新する (SK-r3-17)。"""
    lines = path.read_text(encoding="utf-8").splitlines()
    out: list[str] = []
    for line in lines:
        if line.startswith("- Verdict:"):
            out.append(f"- Verdict: {label}")
        elif line.startswith("- Timestamp:"):
            out.append(f"- Timestamp: {timestamp}")
        elif line.startswith(("- Ledger reflected at:", "- Pending since:")):
            continue
        else:
            out.append(line)
    timestamp_index = next(i for i, line in enumerate(out) if line.startswith("- Timestamp:"))
    original = next((line[len("- Timestamp:"):].strip() for line in lines if line.startswith("- Timestamp:")), "")
    kept = next((line for line in lines if line.startswith("- Pending since:")), None)
    out[timestamp_index + 1:timestamp_index + 1] = [
        f"- Ledger reflected at: {timestamp}",
        kept if kept is not None else f"- Pending since: {original}",
    ]
    write_verdict_text(path, "\n".join(out) + "\n")


def retry_ledger(ledger: Path, slug: str, spawn_ts: str | None, *, verdict_path: Path | None = None) -> int:
    """TAB-CLOSED-LEDGER-PENDING のあと、台帳への反映だけをやり直す。閉じる要求は出さない。

    便は VERDICT.md の記録 (slug・spawn_ts・tab_session_id・台帳) から解く。今の対象を選ぶのではない。
    記録と台帳の便が全部一致しなければ何も書かない。対応する closed の行が既にあれば追記せずに判定を
    確定し、無いときだけ追記する (何度実行しても同じ完了に収束する・SK-r3-09/10/17)。
    """
    dispatches = [d for d in find_dispatches(load_dispatches(ledger), slug, spawn_ts) if d.get("dir")]
    matched: list[tuple[Dispatch, Path]] = []
    for dispatch in dispatches:
        dispatch_dir = Path(str(dispatch.get("dir")))
        pending = read_pending_record(dispatch_dir, verdict_path=verdict_path) if (verdict_path or dispatch_dir.is_dir()) else None
        if pending is None:
            continue
        if (pending["slug"], pending["spawn_ts"], pending["tab_session_id"]) != (
            dispatch.slug, dispatch.spawn_ts, str(dispatch.tab_session_id),
        ) or not _same_file(pending["ledger"], str(ledger)):
            continue
        matched.append((dispatch, dispatch_dir))
    if len(matched) != 1:
        print(
            f"CONFIG-ERROR: no pending ledger update for {slug} that matches a run in this ledger "
            f"(VERDICT.md must hold a TAB-CLOSED-LEDGER-PENDING record of the same slug, spawn_ts, tab and ledger; "
            f"matches={len(matched)})"
        )
        return 3
    record, dispatch_dir = matched[0]
    label = f"DONE-VERIFIED-CLOSED slug={slug}"
    if not record.closed:
        observed = record.status
        extra: dict[str, object] = {}
        try:
            loaded = dispatch_ledger.load_result(ledger)
            if loaded.pending_close.get(str(record.tab_session_id)) is not None:
                extra[dispatch_ledger.CLOSE_UNKNOWN_FIELD] = ""  # 閉じたことが分かったので、保留を解く
            dispatch_ledger.update_record(
                ledger, slug=record.slug, spawn_ts=record.spawn_ts, tab_session_id=record.tab_session_id,
                status=dispatch_ledger.STATUS_CLOSED, ledger_ts=local_timestamp(), expect_status=observed,
                previous_status=observed, verify="auto-pass", reason="tab-closed-by-watch-ledger-retry", **extra,
            )
        except ValueError as exc:
            print(f"LEDGER-RETRY-FAILED: {exc}", flush=True)
            return 4
    rewrite_verdict_after_retry(verdict_path or dispatch_dir / "VERDICT.md", label, local_timestamp())
    print(f"VERDICT {label}", flush=True)
    return 0


_PARSE_GATE = object()


def verify_done(record, ledger, cwd, spec_path, *, verdict_path=None, gate=_PARSE_GATE,
                dry_run=False, runner=None, check_result=None, before_close=None, check_context=None):
    """印を見たあとの検収。取り次ぎでは便の spec と判定のパスを明示する。"""
    dispatch_dir = Path(record.get("dir"))
    slug = record.slug
    current = current_run(ledger, record)
    if current is not None and current.status in dispatch_ledger.INACTIVE_STATUSES:
        label = (
            f"DONE-SETTLED-ELSEWHERE slug={slug} (the run is already {current.status!r} in the ledger; "
            "nothing written, no close-tab request)"
        )
        if verdict_path is not None:
            write_verdict(verdict_path, label, local_timestamp(), [])
        print(f"VERDICT {label}", flush=True)
        return 2 if current.status == dispatch_ledger.STATUS_LOST else 0
    observed = current.status if current is not None else record.status

    def finish_here(label, code, results, verify):
        return finish(record, dispatch_dir, ledger, label, code, results,
                      {"status": "done", "verify": verify},
                      expect_status=observed, verdict_path=verdict_path)

    if gate is _PARSE_GATE:
        gate = parse_gate(spec_path)
    results = [] if gate is None else (
        run_gate(gate, cwd, runner=runner) if runner else run_gate(gate, cwd)
    )
    if check_result is not None:
        check_result()
    if gate is None:
        return finish_here(f"DONE-NEEDS-REVIEW (no machine gate) slug={slug}", 1, results, "auto-fail")
    failed = [result.command for result in results if not result.passed]
    if failed:
        joined = "; ".join(failed)
        return finish_here(f"DONE-NEEDS-REVIEW slug={slug} failed={joined}", 1, results, "auto-fail")
    if not gate.auto_close or dry_run:
        return finish_here(f"DONE-VERIFIED-KEEP slug={slug}", 0, results, "auto-pass")
    return close_and_finish(record, dispatch_dir, ledger, slug, results, observed,
                            verdict_path=verdict_path, before_close=before_close,
                            check_context=check_context)


def positive_number(value: str) -> float:
    number = float(value)
    if number <= 0:
        raise argparse.ArgumentTypeError("value must be greater than zero")
    return number


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--slug", required=True)
    parser.add_argument("--spawn-ts", help="同一 slug が複数あるときの特定用")
    parser.add_argument("--timeout-min", type=positive_number, default=180.0)
    parser.add_argument("--stall-exit-min", type=positive_number, default=45.0)
    parser.add_argument("--poll-sec", type=positive_number, default=20.0)
    parser.add_argument("--legacy-stall-exit", action="store_true")
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--retry-ledger", action="store_true",
                        help="TAB-CLOSED-LEDGER-PENDING のあと、台帳への反映だけをやり直す (閉じる要求は出さない)")
    return parser.parse_args(argv)


def ensure_guard():
    from dispatch_guard import ensure
    return ensure()


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    try:
        ledger = dispatch_ledger.resolve_ledger_path(None)
    except ValueError as exc:
        print(f"CONFIG-ERROR: {exc}")
        return 3
    if not ledger.is_file():
        print(f"CONFIG-ERROR: ledger is missing: {ledger}")
        return 3
    if args.retry_ledger:
        # 便は VERDICT.md の記録から解く。今の対象を選ばない (同じ slug・フォルダの新しい便に書かない)
        return retry_ledger(ledger, args.slug, args.spawn_ts)
    record, error = select_dispatch(ledger, args.slug, args.spawn_ts)
    if record is None:
        print(f"CONFIG-ERROR: {error}")
        return 3
    missing = [name for name in ("dir", "cwd") if not record.get(name)]
    if not record.tab_session_id:
        missing.append("tab_session_id")
    if missing:
        print(f"CONFIG-ERROR: required field is missing: {', '.join(missing)}")
        return 3

    dispatch_dir = Path(str(record.get("dir")))
    cwd = Path(str(record.get("cwd")))
    spec_path = dispatch_dir / "spec.md"
    if not dispatch_dir.is_dir():
        print(f"CONFIG-ERROR: dispatch dir is missing: {dispatch_dir}")
        return 3
    if not spec_path.is_file():
        print(f"CONFIG-ERROR: spec is missing: {spec_path}")
        return 3
    if not cwd.is_dir():
        print(f"CONFIG-ERROR: cwd is missing: {cwd}")
        return 3

    gate = parse_gate(spec_path)
    done_path = dispatch_dir / "DONE.md"
    start = time.monotonic()
    no_log_since: float | None = None
    polls = 0
    handed_to_guard = False
    while True:
        elapsed_min = (time.monotonic() - start) / 60.0
        if done_path.is_file():
            return verify_done(record, ledger, cwd, spec_path, gate=gate, dry_run=args.dry_run)

        activity = dispatch_activity(record, ledger=ledger)
        log_age = activity.age_min if activity.state in ("RUNNING", "STALL") else -1.0
        log_name = activity.log_name
        now = time.monotonic()
        stalled = log_age >= args.stall_exit_min
        if log_age < 0:
            no_log_since = no_log_since or now
            no_log_age = (now - no_log_since) / 60.0
            stalled = no_log_age >= 5.0 + args.stall_exit_min
            state = activity.state
        else:
            no_log_since = None
            state = "RUNNING"
        if stalled:
            if args.legacy_stall_exit:
                return finish(record, dispatch_dir, ledger, f"STALL slug={args.slug}", 2)
            if not handed_to_guard:
                try:
                    dispatch_ledger.update_record(ledger, slug=record.slug,
                        spawn_ts=record.spawn_ts, tab_session_id=record.tab_session_id,
                        event="stall-handed-to-guard", expect_status=observed_status(ledger, record))
                except dispatch_ledger.LedgerStateChanged as exc:
                    print(f"LEDGER-STATE-CHANGED: {exc}", flush=True)
                ensure_guard()
                handed_to_guard = True
        current = [d for d in load_dispatches(ledger)
                   if d.slug == record.slug and d.tab_session_id == record.tab_session_id]
        if current and current[-1].status == "lost":
            return finish(record, dispatch_dir, ledger, f"TAB-GONE slug={args.slug}", 2)
        if elapsed_min >= args.timeout_min:
            return finish(record, dispatch_dir, ledger, f"TIMEOUT slug={args.slug}", 2)
        polls += 1
        if polls % 10 == 0:
            print(
                f"{state} slug={args.slug} elapsed_min={elapsed_min:.1f} "
                f"log={log_name or '-'}",
                flush=True,
            )
        time.sleep(args.poll_sec)


if __name__ == "__main__":
    for output_stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(output_stream, "reconfigure", None)
        if reconfigure is not None:
            reconfigure(encoding="utf-8", errors="replace")
    raise SystemExit(main())
