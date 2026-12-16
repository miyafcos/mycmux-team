from __future__ import annotations

import errno
import json
import sys
import time
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO_ROOT / "scripts"))

import savepoint_publish as sp  # noqa: E402
import savepoint_join as sj  # noqa: E402

SESSION_ID = "aaaabbbb-1111-2222-3333-444455556666"
CWD_WIN = "C:\\Users\\alice\\Alice Dropbox\\TeamX\\事務関係\\案件A"
DROPBOX_ROOT = "C:\\Users\\alice\\Alice Dropbox\\TeamX"


def test_rename_with_retry_recovers_from_access_denied(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    src = tmp_path / "src"
    dst = tmp_path / "dst"
    src.mkdir()
    original_rename = Path.rename
    attempts = 0
    sleeps: list[float] = []

    def flaky_rename(path: Path, target: Path) -> Path:
        nonlocal attempts
        attempts += 1
        if attempts < 3:
            raise PermissionError(errno.EACCES, "injected access denied", str(path))
        return original_rename(path, target)

    monkeypatch.setattr(Path, "rename", flaky_rename)
    monkeypatch.setattr(sp.time, "sleep", sleeps.append)

    sp._rename_with_retry(src, dst)

    assert attempts == 3
    assert sleeps == [0.05, 0.1]
    assert dst.is_dir()


def test_rename_with_retry_does_not_retry_other_errors(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    src = tmp_path / "src"
    dst = tmp_path / "dst"
    src.mkdir()
    attempts = 0
    sleeps: list[float] = []

    def failed_rename(path: Path, target: Path) -> Path:
        nonlocal attempts
        attempts += 1
        raise OSError(errno.ENOSPC, "injected disk full", str(path))

    monkeypatch.setattr(Path, "rename", failed_rename)
    monkeypatch.setattr(sp.time, "sleep", sleeps.append)

    with pytest.raises(OSError) as exc_info:
        sp._rename_with_retry(src, dst)

    assert exc_info.value.errno == errno.ENOSPC
    assert attempts == 1
    assert sleeps == []


@pytest.mark.parametrize(
    ("tag", "expected"),
    [
        (0xA0000003, True),  # junction / mount point
        (0xA000000C, True),  # symbolic link
        (0x9000001A, False),  # Cloud Files placeholder (Dropbox Smart Sync)
        (0, False),
    ],
)
def test_reparse_tag_filter_allows_cloud_placeholders(tag: int, expected: bool) -> None:
    assert sp._is_name_surrogate_reparse_tag(tag) is expected


def _tool_use(name: str, file_path: str) -> dict:
    return {"type": "tool_use", "id": "toolu_x", "name": name, "input": {"file_path": file_path}}


def write_fixture_transcript(projects_dir: Path, cwd: str, session_id: str) -> Path:
    project_dir = projects_dir / sp.sanitize_project_dir(cwd)
    project_dir.mkdir(parents=True, exist_ok=True)
    lines = [
        {"type": "mode", "mode": "normal", "sessionId": session_id},
        {
            "type": "user",
            "cwd": cwd,
            "gitBranch": "master",
            "sessionId": session_id,
            "message": {"role": "user", "content": "第3問の組版を直してほしい"},
        },
        {
            "type": "user",
            "isMeta": True,
            "sessionId": session_id,
            "message": {"role": "user", "content": "<command-name>/model</command-name>"},
        },
        {
            "type": "assistant",
            "cwd": cwd,
            "sessionId": session_id,
            "message": {
                "role": "assistant",
                "content": [
                    {"type": "text", "text": "了解です。原稿を確認します。"},
                    _tool_use("Read", cwd + "\\原稿\\第3問.md"),
                    _tool_use("Edit", cwd + "\\原稿\\第3問.md"),
                    _tool_use("Write", "C:\\Users\\alice\\work\\tmp_note.txt"),
                ],
            },
        },
        {
            "type": "user",
            "cwd": cwd,
            "sessionId": session_id,
            "message": {"role": "user", "content": "ありがとう。図版の差し替えまでやって"},
        },
        {
            "type": "assistant",
            "cwd": cwd,
            "sessionId": session_id,
            "message": {
                "role": "assistant",
                "content": [{"type": "text", "text": "図版差し替えまで完了しました。残りは検版です。"}],
            },
        },
    ]
    path = project_dir / f"{session_id}.jsonl"
    path.write_text("\n".join(json.dumps(line, ensure_ascii=False) for line in lines), encoding="utf-8")
    return path


def run_publish(tmp_path: Path, **overrides: str) -> dict:
    projects_dir = tmp_path / "projects"
    online_dir = tmp_path / "online"
    write_fixture_transcript(projects_dir, CWD_WIN, SESSION_ID)
    argv = [
        "--cwd", CWD_WIN,
        "--session", overrides.pop("session", SESSION_ID),
        "--online-dir", str(online_dir),
        "--dropbox-root", DROPBOX_ROOT,
        "--author", "alice",
        "--machine", "test-pc",
        "--claude-projects-dir", str(projects_dir),
        "--config", str(tmp_path / "no-config.json"),
    ]
    for key, value in overrides.items():
        argv += [f"--{key.replace('_', '-')}", value]
    args = sp.build_parser().parse_args(argv)
    return sp.publish(args)


def test_records_r2_recovers_the_newest_readable_backup(tmp_path: Path) -> None:
    head = tmp_path / "alice_aaaabbbb"

    def backup(name: str) -> Path:
        path = head.with_suffix(f".old-{name}")
        path.mkdir()
        return path

    missing = backup("a")
    assert sp.read_head_manifest_with_recovery(head) is None
    for name in ["b", "c"]:
        manifest = {"claude_session_id": SESSION_ID, "summary_line": name}
        (backup(name) / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
    (backup("d") / "manifest.json").write_text("{", encoding="utf-8")
    newest = backup("e")
    assert sp.read_head_manifest_with_recovery(head)["summary_line"] == "c"
    assert missing.is_dir() and newest.is_dir()
    head.mkdir()
    with pytest.raises(RuntimeError, match="manifest.json"):
        sp.read_head_manifest_with_recovery(head)


def test_hybrid_publish_requires_canonical_grouping_but_reads_legacy_heads(tmp_path: Path) -> None:
    cases = json.loads((REPO_ROOT / "tests/fixtures/savepoint-heads.json").read_text(encoding="utf-8"))

    def identity(session: str):
        return sp.manifest_identity({"agent_kind": "claude-codex", "agent_session_id": session})

    compact = cases["legacy_hybrid_uuid"]
    for valid in [cases["first"], cases["first"].upper(), compact, compact.upper()]:
        assert identity(valid) == ("claude-codex", valid)
    write_fixture_transcript(tmp_path / "projects", CWD_WIN, compact)
    with pytest.raises(ValueError, match="exact UUID"):
        run_publish(tmp_path, agent_kind="claude-codex", session=compact)
    for invalid in cases["invalid_hybrid_uuids"]:
        with pytest.raises(ValueError):
            identity(invalid)
        with pytest.raises(ValueError, match="exact UUID"):
            run_publish(tmp_path, agent_kind="claude-codex", session=invalid)


@pytest.mark.parametrize("kind", ["claude", "claude-codex", "codex"])
def test_uuidv7_savepoint_heads_share_rust_names_and_recover(tmp_path, kind, monkeypatch):
    cases = json.loads((REPO_ROOT / "tests/fixtures/savepoint-heads.json").read_text(encoding="utf-8"))
    first, second = cases["first"], cases["second"]
    monkeypatch.setenv("MYCMUX_RUNTIME_DIR", str(tmp_path / "runtime"))
    for session in [first, second]:
        write_fixture_transcript(tmp_path / "projects", CWD_WIN, session)

    def publish(session, record="current"):
        # Exercise the same naming inputs as Rust with local sample transcripts.
        # The CLI itself only offers Claude and Claude-Codex.
        args = sp.build_parser().parse_args([
            "--session", session, "--record-kind", record, "--author", "yamada",
            "--online-dir", str(tmp_path / "online"), "--cwd", CWD_WIN,
            "--claude-projects-dir", str(tmp_path / "projects"), "--dropbox-root", DROPBOX_ROOT,
            "--config", str(tmp_path / "no-config.json"),
        ])
        args.agent_kind = kind
        return sp.publish(args)

    short, long = (tmp_path / "online" / name for name in cases[kind])
    a = publish(first)
    assert Path(a["bundle_dir"]) == short
    path = short / "manifest.json"
    pinned = {**json.loads(path.read_text(encoding="utf-8")), "pinned": True}
    path.write_text(json.dumps(pinned), encoding="utf-8")
    b = publish(second)
    assert Path(b["bundle_dir"]) == long
    assert b["checkpoint_id"] != a["checkpoint_id"]
    assert json.loads((long / "manifest.json").read_text(encoding="utf-8"))["pinned"] is False
    long.rename(long.with_suffix(".old-crash"))
    assert publish(second, "final")["checkpoint_id"] == b["checkpoint_id"]
    assert json.loads(path.read_text(encoding="utf-8")) == pinned
    short.rename(short.with_suffix(".old-crash"))
    child = publish(second)
    assert Path(child["bundle_dir"]) == long
    assert child["parent_checkpoint_id"] == b["checkpoint_id"]
    assert publish(first)["checkpoint_id"] == a["checkpoint_id"]
    assert json.loads(path.read_text(encoding="utf-8"))["pinned"] is True


@pytest.mark.parametrize("record", ["current", "final"])
@pytest.mark.parametrize("bad", ["{", "{}", "null"])
def test_unreadable_savepoint_head_is_preserved(tmp_path, record, bad):
    head = Path(run_publish(tmp_path)["bundle_dir"])
    head.rename(head.with_suffix(".old-crash"))
    head.mkdir()
    path = head / "manifest.json"
    path.write_text(bad, encoding="utf-8")
    with pytest.raises(RuntimeError, match="manifest.json"):
        run_publish(tmp_path, record_kind=record)
    assert path.read_text(encoding="utf-8") == bad


def test_savepoint_head_checks_kind_and_never_reclaims_a_vacant_short_name(tmp_path):
    first = run_publish(tmp_path)
    short = Path(first["bundle_dir"])
    path = short / "manifest.json"
    foreign = {"agent_kind": "codex", "agent_session_id": SESSION_ID}
    path.write_text(json.dumps(foreign), encoding="utf-8")
    second = run_publish(tmp_path)
    full = short.parent / f"alice_{SESSION_ID}"
    assert Path(second["bundle_dir"]) == full
    assert json.loads(path.read_text(encoding="utf-8")) == foreign
    short.rename(short.with_suffix(".unavailable"))
    assert run_publish(tmp_path)["checkpoint_id"] == second["checkpoint_id"]
    assert not short.exists()
    (full / "manifest.json").write_text(json.dumps(foreign), encoding="utf-8")
    with pytest.raises(RuntimeError, match="identity"):
        run_publish(tmp_path, record_kind="final")
    assert json.loads((full / "manifest.json").read_text(encoding="utf-8")) == foreign


def test_legacy_hybrid_head_is_not_overwritten_by_a_canonical_publish(tmp_path: Path) -> None:
    compact = SESSION_ID.replace("-", "")
    head = tmp_path / "online" / f"alice_claude-codex_{compact[:8]}"
    (head / "transcript").mkdir(parents=True)
    original = {"agent_kind": "claude-codex", "agent_session_id": compact}
    (head / "manifest.json").write_text(json.dumps(original), encoding="utf-8")
    transcript = head / "transcript" / f"{compact}.jsonl"
    transcript.write_text("original\n", encoding="utf-8")

    saved = Path(run_publish(tmp_path, agent_kind="claude-codex")["bundle_dir"])
    assert saved == head.parent / f"alice_claude-codex_{SESSION_ID}"
    assert sp.read_head_manifest_with_recovery(saved)["agent_session_id"] == SESSION_ID
    assert (saved / "transcript" / f"{SESSION_ID}.jsonl").is_file()
    assert sp.read_head_manifest_with_recovery(head) == original
    assert transcript.read_text(encoding="utf-8") == "original\n"


def test_savepoint_legacy_claude_identity_keeps_head(tmp_path):
    first = run_publish(tmp_path)
    path = Path(first["bundle_dir"]) / "manifest.json"
    legacy = json.loads(path.read_text(encoding="utf-8"))
    del legacy["agent_kind"], legacy["agent_session_id"]
    path.write_text(json.dumps(legacy), encoding="utf-8")
    assert run_publish(tmp_path)["checkpoint_id"] == first["checkpoint_id"]


def test_sanitize_matches_observed_claude_behavior() -> None:
    assert sp.sanitize_project_dir("C:\\Users\\example") == "C--Users-example"
    assert sp.sanitize_project_dir("C:\\Users\\example\\tmp_phase0_savepoint\\a") == (
        "C--Users-example-tmp-phase0-savepoint-a"
    )


def test_hybrid_bundle_keeps_distinct_identity_and_finalization(tmp_path: Path) -> None:
    native = run_publish(tmp_path)
    hybrid = run_publish(tmp_path, agent_kind="claude-codex")
    assert native["bundle_dir"] != hybrid["bundle_dir"]
    bundle = Path(hybrid["bundle_dir"])
    assert bundle.name == f"alice_claude-codex_{SESSION_ID[:8]}"
    manifest = json.loads((bundle / "manifest.json").read_text(encoding="utf-8"))
    assert sp.manifest_identity(manifest) == ("claude-codex", SESSION_ID)
    assert manifest["claude_session_id"] is None
    manifest["claude_session_id"] = SESSION_ID
    with pytest.raises(ValueError):
        sp.manifest_identity(manifest)
    final = run_publish(tmp_path, agent_kind="claude-codex", record_kind="final")
    repeated = run_publish(tmp_path, agent_kind="claude-codex", record_kind="final")
    assert repeated["checkpoint_id"] == final["checkpoint_id"]
    assert repeated["bundle_dir"] == final["bundle_dir"]


@pytest.mark.parametrize("session", ["latest", "../outside", "missing-id"])
def test_hybrid_savepoint_rejects_nonexact_identity(tmp_path: Path, session: str) -> None:
    with pytest.raises(ValueError, match="exact UUID"):
        run_publish(tmp_path, agent_kind="claude-codex", session=session)
    assert not (tmp_path / "online").exists()


def test_hybrid_default_root_is_not_native_claude(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    wrapper = tmp_path / ".claude-codex" / "config" / "projects"
    write_fixture_transcript(wrapper, CWD_WIN, SESSION_ID)
    args = sp.build_parser().parse_args(["--agent-kind", "claude-codex", "--session", SESSION_ID,
        "--cwd", CWD_WIN, "--online-dir", str(tmp_path / "output"), "--config", str(tmp_path / "missing.json")])
    result = sp.publish(args)
    assert Path(result["bundle_dir"]).is_dir()
    assert not (tmp_path / ".claude").exists()


def test_publish_and_join_keep_the_claude_collaboration_choice(tmp_path, monkeypatch):
    runtime = tmp_path / "runtime"
    profile = {"subagent_model": "fable", "collab": {"agy": {}, "codex": {"model": "gpt-6.2-sol"}}}
    marker = runtime / "claude-launch/sessions" / SESSION_ID
    marker.parent.mkdir(parents=True)
    marker.write_text(json.dumps(profile, separators=(",", ":")) + "\n", encoding="utf-8")
    monkeypatch.setenv("MYCMUX_RUNTIME_DIR", str(runtime))
    bundle = Path(run_publish(tmp_path)["bundle_dir"])
    assert "codex_collab" not in sj.read_manifest(bundle)
    args = sj.build_parser().parse_args([str(bundle), "--home", str(tmp_path)])
    assert sj.join(args)["launch_profile"] == {"subagent_models": ["fable"], "collab": {"agy": {}, "codex": {"models": ["gpt-6.2-sol"]}}}

    hybrid = Path(run_publish(tmp_path, agent_kind="claude-codex")["bundle_dir"])
    assert "launch_profile" not in sj.read_manifest(hybrid)


def test_publish_bundle_contents(tmp_path: Path) -> None:
    result = run_publish(tmp_path)
    bundle = Path(result["bundle_dir"])
    assert bundle.name == f"alice_{SESSION_ID[:8]}"

    manifest = json.loads((bundle / "manifest.json").read_text(encoding="utf-8"))
    assert manifest["schema"] == 1
    assert manifest["agent_kind"] == "claude"
    assert manifest["agent_session_id"] == SESSION_ID
    assert manifest["claude_session_id"] == SESSION_ID
    assert manifest["cwd"] == "{DROPBOX}/事務関係/案件A"
    assert manifest["git_branch"] == "master"
    assert manifest["lifecycle"]["status"] == "active"
    assert manifest["lifecycle"]["final_checkpoint"] is False
    assert manifest["lifecycle"]["checkpoint_id"] == result["checkpoint_id"]
    assert "{DROPBOX}/事務関係/案件A/原稿/第3問.md" in manifest["files_written"]
    # Dropbox 外パスはトークン化されず warning に載る
    assert any("tmp_note.txt" in w for w in manifest["warnings"])

    handoff = (bundle / "handoff.md").read_text(encoding="utf-8")
    for snippet in [
        "第3問の組版を直してほしい",          # 依頼の始まり
        "図版差し替えまで完了しました",        # 現在地 = 最後の応答
        "{DROPBOX}/事務関係/案件A/原稿/第3問.md",
        "⚠Dropbox外",
        "## 次の一手",
    ]:
        assert snippet in handoff, f"handoff.md に欠落: {snippet}"
    # コマンドラッパー (isMeta) は人間の発話として扱わない
    assert "command-name" not in handoff

    transcript = bundle / "transcript" / f"{SESSION_ID}.jsonl"
    assert transcript.is_file()
    original = tmp_path / "projects" / sp.sanitize_project_dir(CWD_WIN) / f"{SESSION_ID}.jsonl"
    assert transcript.read_bytes() == original.read_bytes()


def test_upsert_keeps_created_at_and_single_entry(tmp_path: Path) -> None:
    first = run_publish(tmp_path)
    manifest1 = json.loads((Path(first["bundle_dir"]) / "manifest.json").read_text(encoding="utf-8"))
    time.sleep(1.1)  # timespec="seconds" のため
    second = run_publish(tmp_path, summary="2回目の公開")
    manifest2 = json.loads((Path(second["bundle_dir"]) / "manifest.json").read_text(encoding="utf-8"))

    assert first["bundle_dir"] == second["bundle_dir"]
    assert manifest2["created_at"] == manifest1["created_at"]
    assert manifest2["updated_at"] > manifest1["updated_at"]
    assert manifest2["summary_line"] == "2回目の公開"
    assert manifest2["lifecycle"]["checkpoint_id"] == manifest1["lifecycle"]["checkpoint_id"]
    online_dir = Path(first["bundle_dir"]).parent
    entries = [p for p in online_dir.iterdir() if p.is_dir()]
    assert len(entries) == 1, f"upsert なのにエントリが増えた: {entries}"


def test_upsert_preserves_pinned(tmp_path: Path) -> None:
    first = run_publish(tmp_path)
    manifest_path = Path(first["bundle_dir"]) / "manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    manifest["pinned"] = True
    manifest_path.write_text(json.dumps(manifest, ensure_ascii=False), encoding="utf-8")

    second = run_publish(tmp_path, summary="ピン維持の確認")
    manifest2 = json.loads((Path(second["bundle_dir"]) / "manifest.json").read_text(encoding="utf-8"))
    assert manifest2["pinned"] is True


def test_final_record_is_immutable_and_next_publish_starts_child(tmp_path: Path) -> None:
    current = run_publish(tmp_path)
    finalized = run_publish(tmp_path, record_kind="final")

    assert finalized["record_kind"] == "final"
    assert finalized["checkpoint_id"] == current["checkpoint_id"]
    final_dir = Path(finalized["bundle_dir"])
    assert final_dir.parent.name == sp.FINAL_RECORDS_DIR
    final_manifest = json.loads((final_dir / "manifest.json").read_text(encoding="utf-8"))
    assert final_manifest["lifecycle"]["status"] == "closed"
    assert final_manifest["lifecycle"]["final_checkpoint"] is True
    assert final_manifest["lifecycle"]["closed_reason"] == "manual"
    original_record = (final_dir / "manifest.json").read_bytes()

    repeated = run_publish(tmp_path, record_kind="final", summary="上書きされてはいけない見出し")
    assert repeated["updated"] is True
    assert repeated["summary_line"] == finalized["summary_line"]
    assert repeated["files_read"] == 0
    assert (final_dir / "manifest.json").read_bytes() == original_record

    head_dir = final_dir.parents[1] / f"alice_{SESSION_ID[:8]}"
    head_manifest = json.loads((head_dir / "manifest.json").read_text(encoding="utf-8"))
    assert head_manifest["lifecycle"]["status"] == "closed"
    assert head_manifest["lifecycle"]["final_checkpoint"] is False

    resumed = run_publish(tmp_path, summary="続きの現在地")
    assert resumed["checkpoint_id"] != finalized["checkpoint_id"]
    assert resumed["parent_checkpoint_id"] == finalized["checkpoint_id"]
    resumed_manifest = json.loads((head_dir / "manifest.json").read_text(encoding="utf-8"))
    assert resumed_manifest["lifecycle"]["status"] == "active"

    newer_head = (head_dir / "manifest.json").read_bytes()
    sp.write_head_from_final_record(final_dir, head_dir, final_dir.parents[1])
    assert (head_dir / "manifest.json").read_bytes() == newer_head


def test_finalize_after_trashed_final_starts_new_checkpoint(tmp_path: Path) -> None:
    current = run_publish(tmp_path)
    finalized = run_publish(tmp_path, record_kind="final")
    final_dir = Path(finalized["bundle_dir"])
    online_dir = final_dir.parents[1]
    head_dir = online_dir / f"alice_{SESSION_ID[:8]}"
    trash_dir = online_dir / "_trash" / "11111111-2222-4333-8444-555555555555"
    trash_dir.parent.mkdir()
    sp._rename_with_retry(final_dir, trash_dir)

    head_manifest_path = head_dir / "manifest.json"
    head_manifest = json.loads(head_manifest_path.read_text(encoding="utf-8"))
    head_manifest[sp.TRASHED_FINAL_CHECKPOINT_FIELD] = finalized["checkpoint_id"]
    head_manifest_path.write_text(json.dumps(head_manifest), encoding="utf-8")

    repeated = run_publish(tmp_path, record_kind="final", summary="ゴミ箱移動後の続き")

    assert current["checkpoint_id"] == finalized["checkpoint_id"]
    assert repeated["checkpoint_id"] != finalized["checkpoint_id"]
    assert repeated["parent_checkpoint_id"] == finalized["checkpoint_id"]
    assert trash_dir.is_dir()
    assert Path(repeated["bundle_dir"]).is_dir()
    repaired_head = json.loads(head_manifest_path.read_text(encoding="utf-8"))
    assert sp.TRASHED_FINAL_CHECKPOINT_FIELD not in repaired_head


def test_trashed_final_retry_reuses_bootstrapped_checkpoint(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    finalized = run_publish(tmp_path, record_kind="final")
    final_dir = Path(finalized["bundle_dir"])
    online_dir = final_dir.parents[1]
    head_dir = online_dir / f"alice_{SESSION_ID[:8]}"
    trash_dir = online_dir / "_trash" / "11111111-2222-4333-8444-555555555555"
    trash_dir.parent.mkdir()
    sp._rename_with_retry(final_dir, trash_dir)
    head_manifest_path = head_dir / "manifest.json"
    head_manifest = json.loads(head_manifest_path.read_text(encoding="utf-8"))
    head_manifest[sp.TRASHED_FINAL_CHECKPOINT_FIELD] = finalized["checkpoint_id"]
    head_manifest_path.write_text(json.dumps(head_manifest), encoding="utf-8")

    original_atomic_create_dir = sp.atomic_create_dir
    bootstrapped: dict[str, str] = {}

    def fail_after_bootstrap(_tmp_dir: Path, _target_dir: Path) -> bool:
        bootstrap = json.loads(head_manifest_path.read_text(encoding="utf-8"))
        bootstrapped["checkpoint_id"] = bootstrap["lifecycle"]["checkpoint_id"]
        assert bootstrapped["checkpoint_id"] != finalized["checkpoint_id"]
        assert bootstrap["lifecycle"]["parent_checkpoint_id"] == finalized["checkpoint_id"]
        raise RuntimeError("injected immutable creation failure")

    monkeypatch.setattr(sp, "atomic_create_dir", fail_after_bootstrap)
    with pytest.raises(RuntimeError, match="injected immutable creation failure"):
        run_publish(tmp_path, record_kind="final")
    monkeypatch.setattr(sp, "atomic_create_dir", original_atomic_create_dir)

    repeated = run_publish(tmp_path, record_kind="final")

    assert repeated["checkpoint_id"] == bootstrapped["checkpoint_id"]
    assert repeated["parent_checkpoint_id"] == finalized["checkpoint_id"]
    records = [
        path.name
        for path in (online_dir / sp.FINAL_RECORDS_DIR).iterdir()
        if path.is_dir() and not path.name.startswith(".")
    ]
    assert records == [repeated["checkpoint_id"]]


def test_final_identity_mismatch_is_not_overwritten(tmp_path: Path) -> None:
    current = run_publish(tmp_path)
    online_dir = Path(current["bundle_dir"]).parent
    final_dir = online_dir / sp.FINAL_RECORDS_DIR / current["checkpoint_id"]
    final_dir.mkdir(parents=True)
    mismatch = {
        "schema": 1,
        "agent_kind": "codex",
        "agent_session_id": SESSION_ID,
        "lifecycle": {
            "status": "closed",
            "checkpoint_id": current["checkpoint_id"],
            "final_checkpoint": True,
        },
    }
    manifest_path = final_dir / "manifest.json"
    manifest_path.write_text(json.dumps(mismatch), encoding="utf-8")
    original = manifest_path.read_bytes()

    with pytest.raises(RuntimeError, match="identity mismatch"):
        run_publish(tmp_path, record_kind="final")

    assert manifest_path.read_bytes() == original


def test_current_rotates_when_final_exists_but_head_is_active(tmp_path: Path) -> None:
    current = run_publish(tmp_path)
    finalized = run_publish(tmp_path, record_kind="final")
    final_dir = Path(finalized["bundle_dir"])
    head_dir = final_dir.parents[1] / f"alice_{SESSION_ID[:8]}"
    head_manifest = json.loads((head_dir / "manifest.json").read_text(encoding="utf-8"))
    head_manifest["lifecycle"]["status"] = "active"
    head_manifest["lifecycle"]["final_checkpoint"] = False
    (head_dir / "manifest.json").write_text(json.dumps(head_manifest), encoding="utf-8")

    resumed = run_publish(tmp_path, summary="取りこぼし後の続き")

    assert current["checkpoint_id"] == finalized["checkpoint_id"]
    assert resumed["checkpoint_id"] != finalized["checkpoint_id"]
    assert resumed["parent_checkpoint_id"] == finalized["checkpoint_id"]


def test_finalize_recovers_checkpoint_id_from_interrupted_swap(tmp_path: Path) -> None:
    current = run_publish(tmp_path)
    finalized = run_publish(tmp_path, record_kind="final")
    final_dir = Path(finalized["bundle_dir"])
    head_dir = final_dir.parents[1] / f"alice_{SESSION_ID[:8]}"
    stranded_head = head_dir.with_name(head_dir.name + ".old-crash")
    sp._rename_with_retry(head_dir, stranded_head)

    repeated = run_publish(tmp_path, record_kind="final")

    assert repeated["checkpoint_id"] == current["checkpoint_id"]
    assert repeated["checkpoint_id"] == finalized["checkpoint_id"]
    records = [path for path in final_dir.parent.iterdir() if path.is_dir() and not path.name.startswith(".")]
    assert records == [final_dir]
    repaired = json.loads((head_dir / "manifest.json").read_text(encoding="utf-8"))
    assert repaired["lifecycle"]["status"] == "closed"


def test_final_records_path_must_be_a_real_directory(tmp_path: Path) -> None:
    online_dir = tmp_path / "online"
    online_dir.mkdir()
    (online_dir / sp.FINAL_RECORDS_DIR).write_text("not a directory", encoding="utf-8")

    with pytest.raises(RuntimeError, match="real directory"):
        sp.safe_final_records_dir(online_dir, True)


def test_local_store_resolver_ignores_an_old_shared_directory(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # A mycmux pane injects MYCMUX_RUNTIME_DIR; this test models the no-env case.
    monkeypatch.delenv("MYCMUX_RUNTIME_DIR", raising=False)
    home = tmp_path / "home"
    shared = tmp_path / "shared"
    (home / ".mycmux").mkdir(parents=True)
    shared.mkdir()

    resolved = sp.resolve_local_savepoint_dir(
        None,
        {"online_dir": str(shared)},
        home=home,
    )

    assert resolved == home.resolve() / ".mycmux" / "savepoints"


def test_local_store_resolver_uses_the_injected_runtime_directory(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    runtime = tmp_path / "profile-runtime"
    monkeypatch.setenv("MYCMUX_RUNTIME_DIR", str(runtime))

    resolved = sp.resolve_local_savepoint_dir(None, {}, home=tmp_path / "home")

    assert resolved == runtime / "savepoints"


def test_local_store_resolver_reuses_an_existing_mycmux_legacy_path(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("MYCMUX_RUNTIME_DIR", raising=False)
    home = tmp_path / "home"
    existing = home / ".mycmux" / "online-dev"
    existing.mkdir(parents=True)

    resolved = sp.resolve_local_savepoint_dir(
        None,
        {"online_dir": str(existing)},
        home=home,
    )

    assert resolved == existing.resolve()


def test_latest_picks_most_recent_session(tmp_path: Path) -> None:
    projects_dir = tmp_path / "projects"
    older = "99998888-1111-2222-3333-444455556666"
    write_fixture_transcript(projects_dir, CWD_WIN, older)
    old_file = projects_dir / sp.sanitize_project_dir(CWD_WIN) / f"{older}.jsonl"
    past = time.time() - 3600
    import os

    os.utime(old_file, (past, past))
    result = run_publish(tmp_path, session="latest")
    assert result["session_id"] == SESSION_ID


def test_missing_session_raises(tmp_path: Path) -> None:
    with pytest.raises(FileNotFoundError):
        run_publish(tmp_path, session="00000000-0000-0000-0000-000000000000")


def test_summary_autogenerated_from_last_prompt(tmp_path: Path) -> None:
    result = run_publish(tmp_path)
    assert result["summary_line"].startswith("ありがとう。図版の差し替え")

@pytest.mark.parametrize("broken", json.loads((REPO_ROOT / "tests/fixtures/claude-launch-invalid.json").read_text(encoding="utf-8")))
def test_unknown_private_profile_fields_cannot_enter_a_manifest(tmp_path, broken, monkeypatch):
    from claude_launch_profile import session_profile
    records = tmp_path / "claude-launch/sessions"
    records.mkdir(parents=True)
    (records / SESSION_ID).write_text(json.dumps(broken), encoding="utf-8")
    with pytest.raises(ValueError, match=SESSION_ID):
        session_profile(tmp_path, SESSION_ID)
    monkeypatch.setenv("MYCMUX_RUNTIME_DIR", str(tmp_path))
    with pytest.raises(ValueError, match=SESSION_ID):
        run_publish(tmp_path)
    assert not (tmp_path / "online").exists()

@pytest.mark.parametrize("case", json.loads((REPO_ROOT / "tests/fixtures/claude-launch-wire-shapes.json").read_text(encoding="utf-8")))
def test_publication_accepts_only_known_legacy_and_plural_wire_shapes(case):
    from claude_launch_profile import portable_profile
    if case["accepted"]:
        assert portable_profile(case["profile"]).get("subagent_models", []) == case["models"]
    else:
        with pytest.raises(ValueError):
            portable_profile(case["profile"])
