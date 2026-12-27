"""The release suite must account for every tracked test file."""

import os
from pathlib import Path
import subprocess
import sys

import pytest

ROOT = Path(__file__).resolve().parents[1]
FILES = [
    "test_root.py",
    "tests/test_top.py",
    "tests/perf/test_perf.py",
    "skills/example/tests/test_skill.py",
    "integrations/test_bridge.py",
    "scripts/public_export/test_policy.py",
]


@pytest.mark.parametrize("omit_one", [False, True])
def test_release_pytest_compares_collected_files_with_git(tmp_path, omit_one):
    for name in FILES:
        path = tmp_path / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("def test_sample(): pass\n", encoding="utf-8")
    command = """
from pathlib import Path
import sys
from types import SimpleNamespace

sys.path.insert(0, sys.argv[1])
import run_release_pytest as runner

def tracked(argv, *, cwd):
    assert argv == ["git", "ls-files", "-z", "--", ":(glob)**/test_*.py"]
    assert cwd == Path.cwd()
    return b"".join(name.encode() + b"\\0" for name in sys.argv[2:])

runner.ROOT = Path.cwd()
runner.subprocess = SimpleNamespace(check_output=tracked)
raise SystemExit(runner.main(["-q", "--collect-only", "-p", "no:cacheprovider"]))
"""
    missing = "skills/example/tests/test_skill.py"
    if omit_one:
        (tmp_path / "conftest.py").write_text(
            "def pytest_collection_modifyitems(items):\n"
            "    items[:] = [i for i in items if i.path.name != 'test_skill.py']\n",
            encoding="utf-8",
        )
    result = subprocess.run(
        [sys.executable, "-B", "-X", "utf8", "-c", command, str(ROOT / "tests"), *FILES],
        cwd=tmp_path, capture_output=True, text=True, encoding="utf-8",
        env={**os.environ, "PYTEST_DISABLE_PLUGIN_AUTOLOAD": "1", "PYTEST_ADDOPTS": ""},
    )
    if omit_one:
        assert result.returncode != 0
        assert f"collected {len(FILES)-1} of {len(FILES)}" in result.stderr
        assert missing in result.stderr
    else:
        assert result.returncode == 0, result.stdout + result.stderr
        assert {name + "::test_sample" for name in FILES} <= set(result.stdout.splitlines())
