"""pytest 用の import パス設定 (scripts/ 直下のモジュールを import 可能にする)."""

from __future__ import annotations

import os
import sys
import tempfile
from contextlib import contextmanager
from pathlib import Path

import pytest

# この試験を読み込む前の import パスと読み込み済みのモジュール。同梱の試験が終わったら、ここへ戻す (SK-r3-14)
_PATH_BEFORE = list(sys.path)
_MODULES_BEFORE = set(sys.modules)

# スクリプトの中には、import した時点で Path.home() の下の mycmux CLI を探す物がある。試験をどこから
# 起動しても実ホームを触らないよう、モジュールを import する前に一時のホームとダミーの CLI を用意する。
# この偽の環境は、この試験フォルダの収集と実行の間だけ効かせる。同じプロセスで一緒に収集される
# ほかのスイート (リポの契約試験など) には持ち越さない (SK-r2-10)。
ISOLATED_HOME = Path(tempfile.mkdtemp(prefix="dispatch-skill-tests-"))
_DUMMY_CLI = ISOLATED_HOME / ".mycmux" / "bin" / "mycmux_agent_cli.py"
_DUMMY_CLI.parent.mkdir(parents=True)
_DUMMY_CLI.touch()
_ISOLATED_ENV = {
    "HOME": str(ISOLATED_HOME),
    "USERPROFILE": str(ISOLATED_HOME),
    "MYCMUX_AGENT_CLI": str(_DUMMY_CLI),
}
TESTS_DIR = Path(__file__).resolve().parent


@contextmanager
def isolated_environment():
    """偽の HOME・USERPROFILE・MYCMUX_AGENT_CLI を入れ、出るときに元の値 (無かった物は無い状態) へ戻す。"""
    saved = {name: os.environ.get(name) for name in _ISOLATED_ENV}
    os.environ.update(_ISOLATED_ENV)
    try:
        yield
    finally:
        for name, value in saved.items():
            if value is None:
                os.environ.pop(name, None)
            else:
                os.environ[name] = value


def _inside_tests(path) -> bool:
    try:
        Path(str(path)).resolve().relative_to(TESTS_DIR)
    except (TypeError, ValueError, OSError):
        return False
    return True


@pytest.hookimpl(hookwrapper=True)
def pytest_make_collect_report(collector):
    # 試験ファイルを import する (= スクリプトが import される) 間だけ偽の環境
    if _inside_tests(getattr(collector, "path", None)):
        with isolated_environment():
            yield
    else:
        yield


def _skill_file(module) -> bool:
    """スキルの物 (scripts/ とその兄弟のスキルの部品) で、この試験フォルダの中の物ではないモジュールか。"""
    name = getattr(module, "__file__", None)
    if not isinstance(name, str):
        return False
    try:
        path = Path(name).resolve()
    except (OSError, RuntimeError):
        return False
    if _inside_tests(path):
        return False
    for root in (SCRIPTS_DIR.parent, SCRIPTS_DIR.parents[1] / "mycmux-bridge"):
        try:
            path.relative_to(root)
            return True
        except ValueError:
            continue
    return False


def release_skill_imports():
    """同梱の試験のために読み込んだスキルのモジュールと import パスを手放す (SK-r3-14)。

    環境変数だけ戻しても、読み込み済みのモジュールは偽のホームの台帳・CLI を指したまま残る。同じプロセスで
    あとから普通に import した試験が、それを受け取らないよう、sys.modules から外し、sys.path も戻す。
    """
    for name in [n for n, module in list(sys.modules.items())
                 if n not in _MODULES_BEFORE and _skill_file(module)]:
        sys.modules.pop(name, None)
    before = set(_PATH_BEFORE)
    sys.path[:] = [entry for entry in sys.path if entry in before or not _is_skill_path(entry)]


def _is_skill_path(entry) -> bool:
    try:
        path = Path(str(entry)).resolve()
    except (OSError, RuntimeError, ValueError):
        return False
    if _inside_tests(path):
        return False  # pytest が試験の import に使う道は、pytest 自身の物
    for root in (SCRIPTS_DIR.parent, SCRIPTS_DIR.parents[1] / "mycmux-bridge"):
        try:
            path.relative_to(root)
            return True
        except ValueError:
            continue
    return False


_LAST_ITEM = None


@pytest.hookimpl(trylast=True)
def pytest_collection_modifyitems(session, config, items):
    # 同梱の試験の最後の 1 件 (実行の順) を覚える。それが終わったら手放す
    global _LAST_ITEM
    inside = [item for item in items if _inside_tests(getattr(item, "path", None))]
    _LAST_ITEM = inside[-1] if inside else None


@pytest.hookimpl(hookwrapper=True)
def pytest_runtest_protocol(item):
    # 準備・本体・後片付けの間だけ偽の環境
    if _inside_tests(getattr(item, "path", None)):
        with isolated_environment():
            yield
        if item is _LAST_ITEM:
            release_skill_imports()
    else:
        yield


SCRIPTS_DIR = Path(__file__).resolve().parent.parent
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

# guard_classify calls load_bridge() at import time (test collection), before any fixture runs: bind the sibling
# bridge here so its parser is the one next to these scripts, not whatever BRIDGE_SCRIPT points at by default.
with isolated_environment():
    import dispatch_send as _dispatch_send  # noqa: E402
    _dispatch_send.BRIDGE_SCRIPT = SCRIPTS_DIR.parents[1] / "mycmux-bridge/scripts/mycmux_bridge.py"
    _dispatch_send.load_bridge.cache_clear()


@pytest.fixture
def dispatch_test_home():
    # 同じプロセスで別の conftest.py を読んでも、この試験のホームを渡す。
    return ISOLATED_HOME


@pytest.fixture(autouse=True)
def copied_bridge_only(request, monkeypatch, tmp_path):
    if not _inside_tests(getattr(request.node, "path", None)):
        # 呼び出し側の試験 (この試験フォルダの外) には、この準備を当てない。同梱の試験が終わったあとは
        # スキルのモジュールも手放してあるので、読み込む物が無い (SK-r3-14)
        yield
        return
    import dispatch_send
    dispatch_send.load_bridge.cache_clear()
    monkeypatch.setattr(dispatch_send, "BRIDGE_SCRIPT",
                        SCRIPTS_DIR.parents[1] / "mycmux-bridge/scripts/mycmux_bridge.py")
    monkeypatch.setattr(dispatch_send, "transcript_mtime_for", lambda *_: None)
    monkeypatch.setenv("DISPATCH_GUARD_DIR", str(tmp_path / "guard"))
    yield
    dispatch_send.load_bridge.cache_clear()
