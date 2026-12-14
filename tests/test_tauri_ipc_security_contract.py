"""Keep the embedded Tauri IPC implementation above both security fixes."""

import re
import tomllib
from pathlib import Path

TAURI_DIR = Path(__file__).resolve().parents[1] / "src-tauri"
# GHSA-7gmj-67g7-phm9 (origin checks) and GHSA-w28w-mhc8-qvjv (channel isolation).
MIN_TAURI = (2, 11, 6)


def test_tauri_ipc_security_floor() -> None:
    manifest = tomllib.loads((TAURI_DIR / "Cargo.toml").read_text(encoding="utf-8"))
    lock = tomllib.loads((TAURI_DIR / "Cargo.lock").read_text(encoding="utf-8"))
    locked = [p["version"] for p in lock["package"] if p["name"] == "tauri"]
    assert locked, "Tauri is missing from Cargo.lock"
    for version in locked:
        assert re.fullmatch(r"\d+\.\d+\.\d+", version), version
        assert tuple(map(int, version.split("."))) >= MIN_TAURI, version

    requirement = manifest["dependencies"]["tauri"]["version"]
    floor = re.fullmatch(r"(?:[=~^]|>=)?(\d+)\.(\d+)\.(\d+)", requirement)
    assert floor and tuple(map(int, floor.groups())) >= MIN_TAURI, requirement
