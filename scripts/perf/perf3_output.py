"""Resolve the perf3 artifact directory and publish complete build receipts."""
import json
import os
from pathlib import Path
import sys
from tempfile import NamedTemporaryFile


def perf3_output_dir(repo: Path) -> Path:
    configured = os.environ.get("MYCMUX_PERF3_OUTPUT_DIR")
    return (repo / (configured or "tmp/perf3")).resolve()


def perf3_supervisor_lock() -> Path:
    import pwd

    return Path(pwd.getpwuid(os.geteuid()).pw_dir) / ".mycmux-perf3-supervisor.lock"


def read_build_receipt(path: Path) -> dict:
    try:
        receipt = json.loads(path.read_bytes())
    except (FileNotFoundError, UnicodeDecodeError, json.JSONDecodeError):
        # A previous builder could leave an empty or partial receipt.
        return {}
    return receipt if isinstance(receipt, dict) else {}


def publish_build_receipt(directory: Path, exit_code: int, seconds: int, head: str, log: str) -> None:
    receipt = {"exit": exit_code, "seconds": seconds, "head": head, "log": log}
    with NamedTemporaryFile("w", dir=directory, prefix=".build-result-", encoding="utf-8", delete=False) as f:
        json.dump(receipt, f)
        f.write("\n")
    Path(f.name).replace(directory / "build-result.json")


if __name__ == "__main__":
    if len(sys.argv) == 2:
        print(perf3_output_dir(Path(sys.argv[1])))
    else:
        root, exit_code, seconds, head, log = sys.argv[1:]
        publish_build_receipt(Path(root), int(exit_code), int(seconds), head, log)
