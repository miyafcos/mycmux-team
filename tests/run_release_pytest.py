"""Run pytest on all tracked Python test files, including nested suites."""

import os
from pathlib import Path
import subprocess
import sys

import pytest

ROOT = Path(__file__).resolve().parents[1]


class FileCheck:
    def __init__(self, files: list[str]):
        self.expected = set(files)

    def pytest_collection_finish(self, session):
        collected = {item.path.relative_to(ROOT).as_posix() for item in session.items}
        if collected != self.expected:
            raise pytest.UsageError(
                f"collected {len(collected)} of {len(self.expected)} tracked pytest files, "
                f"missing {sorted(self.expected - collected)}, "
                f"unexpected {sorted(collected - self.expected)}"
            )


def main(options: list[str]) -> int:
    raw = subprocess.check_output(["git", "ls-files", "-z", "--", ":(glob)**/test_*.py"], cwd=ROOT)
    files = raw.decode("utf-8").split("\0")
    if not raw or files.pop() != "" or len(files) != len(set(files)):
        raise SystemExit("Expected a nonempty list of distinct tracked pytest files")
    os.environ["PYTHONDONTWRITEBYTECODE"] = "1"
    return pytest.main([*options, *files], plugins=[FileCheck(files)])


if __name__ == "__main__":
    os.chdir(ROOT)
    sys.path[0] = str(ROOT)
    raise SystemExit(main(sys.argv[1:]))
