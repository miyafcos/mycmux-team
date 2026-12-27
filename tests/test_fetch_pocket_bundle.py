"""scripts/fetch_pocket_bundle.py: unpacking, pinning and the embeddable-Python path fix.

Nothing here touches the network: archives are built in memory.
"""

from __future__ import annotations

import importlib.util
import io
import json
import os
import re
import subprocess
import sys
import tarfile
import zipfile
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("fetch_pocket_bundle", ROOT / "scripts" / "fetch_pocket_bundle.py")
assert SPEC and SPEC.loader
fetch = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(fetch)


def make_zip(entries: dict[str, bytes]) -> bytes:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        for name, data in entries.items():
            archive.writestr(name, data)
    return buffer.getvalue()


EMBED_PTH = "python314.zip\n.\n\n# Uncomment to run site.main() automatically\n#import site\n"


def embed_zip() -> bytes:
    return make_zip(
        {
            "python.exe": b"MZ",
            "pythonw.exe": b"MZ",
            "python314.dll": b"MZ",
            "python314.zip": b"PK",
            "python314._pth": EMBED_PTH.encode(),
        }
    )


def test_the_pinned_pins_are_what_the_release_needs() -> None:
    assert len(fetch.SERVER_COMMIT) == 40
    assert len(fetch.SERVER_TREE_SHA256) == 64
    assert fetch.SERVER_ZIP_URL.endswith(f"{fetch.SERVER_COMMIT}.zip")
    assert fetch.PYTHON_WINDOWS_URL == (
        "https://www.python.org/ftp/python/3.14.11/python-3.14.11-embed-amd64.zip"
    )
    # All three Pythons are pinned: Windows by python.org's published value, the
    # Macs by the SHA256SUMS of the python-build-standalone release.
    assert fetch.PYTHON_SHA256 == {
        "windows-x64": "52b9775fe08eb7344068fb2ea161482cd78fdccbbe921603271cd60aaaec5964",
        "macos-arm64": "31560ea435133f1f81691492e56a84471e618ce242a835eb87e24c79c57c993c",
        "macos-x64": "9e108fdb39f20ebcd1e618c3ece8d34e9b98731429e5f81729c867e94604b191",
    }
    for target, pin in fetch.PYTHON_SHA256.items():
        assert re.fullmatch(r"[0-9a-f]{64}", pin), target
    assert fetch.PYTHON_URL["macos-arm64"] == (
        "https://github.com/astral-sh/python-build-standalone/releases/download/20261215/"
        "cpython-3.14.11%2B20261215-aarch64-apple-darwin-install_only_stripped.tar.gz"
    )
    assert fetch.PYTHON_URL["macos-x64"] == (
        "https://github.com/astral-sh/python-build-standalone/releases/download/20261215/"
        "cpython-3.14.11%2B20261215-x86_64-apple-darwin-install_only_stripped.tar.gz"
    )
    assert set(fetch.PYTHON_URL) == set(fetch.PYTHON_SHA256) == set(fetch.TARGETS)


def test_the_server_folder_is_added_to_the_embeddable_python_path(tmp_path: Path) -> None:
    python_dir = tmp_path / "python"
    fetch.unpack_python(embed_zip(), "python-3.14.11-embed-amd64.zip", "windows-x64", python_dir)
    lines = (python_dir / "python314._pth").read_text(encoding="utf-8").splitlines()
    assert lines == [
        "python314.zip",
        ".",
        "",
        "../server",
        "# Uncomment to run site.main() automatically",
        "#import site",
    ]
    # Before the comment block, and only once, even if run again.
    assert lines.index("../server") < lines.index("#import site")
    fetch.patch_pth(python_dir)
    assert (python_dir / "python314._pth").read_text(encoding="utf-8").count("../server") == 1


def test_an_embeddable_archive_without_pythonw_is_refused(tmp_path: Path) -> None:
    archive = make_zip({"python.exe": b"MZ", "python314._pth": EMBED_PTH.encode()})
    with pytest.raises(SystemExit):
        fetch.unpack_python(archive, "x.zip", "windows-x64", tmp_path / "python")


def test_an_archive_without_a_pth_file_is_refused(tmp_path: Path) -> None:
    archive = make_zip({"python.exe": b"MZ", "pythonw.exe": b"MZ"})
    with pytest.raises(SystemExit):
        fetch.unpack_python(archive, "x.zip", "windows-x64", tmp_path / "python")


def test_tree_hash_depends_on_names_and_bytes_not_on_order() -> None:
    a = {"a.py": b"1", "b/c.py": b"2"}
    assert fetch.tree_hash(a) == fetch.tree_hash(dict(reversed(list(a.items()))))
    assert fetch.tree_hash(a) != fetch.tree_hash({"a.py": b"1", "b/c.py": b"3"})
    assert fetch.tree_hash(a) != fetch.tree_hash({"a.py": b"1", "b/d.py": b"2"})


def test_a_local_clone_gives_the_same_bytes_as_github_whatever_autocrlf_says(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def git(*args: str) -> str:
        return subprocess.run(["git", "-C", str(tmp_path), *args], capture_output=True, text=True, check=True).stdout

    git("init", "-q")
    git("config", "core.autocrlf", "true")
    (tmp_path / "server.py").write_bytes(b"a\nb\n")
    git("add", "server.py")
    git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "x")
    monkeypatch.setattr(fetch, "SERVER_COMMIT", git("rev-parse", "HEAD").strip())
    assert fetch.server_files_from_clone(tmp_path) == {"server.py": b"a\nb\n"}


def test_repo_zip_is_stripped_filtered_and_checked_for_unsafe_paths() -> None:
    archive = make_zip(
        {
            "repo-123/server.py": b"x",
            "repo-123/web/app.js": b"y",
            "repo-123/tests/test_a.py": b"t",
            "repo-123/.gitignore": b"g",
            "repo-123/pytest.ini": b"p",
        }
    )
    files = fetch.files_from_zip(archive, strip_top_folder=True)
    assert sorted(files) == ["server.py", "web/app.js"]
    with pytest.raises(SystemExit):
        fetch.files_from_zip(make_zip({"repo/../evil.py": b"x"}), strip_top_folder=True)


def test_without_a_pinned_hash_nothing_is_unpacked(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys) -> None:
    downloads: list[str] = []
    monkeypatch.setattr(fetch, "download", lambda url: downloads.append(url) or b"")
    # Whatever is pinned for real, this test is about the empty-pin refusal.
    monkeypatch.setattr(fetch, "PYTHON_SHA256", {**fetch.PYTHON_SHA256, "windows-x64": ""})
    monkeypatch.setattr(fetch, "server_files_from_network", lambda: {"server.py": b"x"})
    monkeypatch.setattr(fetch, "SERVER_TREE_SHA256", fetch.tree_hash({"server.py": b"x"}))
    with pytest.raises(SystemExit) as stop:
        fetch.main(["--target", "windows-x64", "--out", str(tmp_path / "out")])
    assert "not pinned" in str(stop.value)
    # The Python archive was never even requested.
    assert downloads == []
    assert not (tmp_path / "out" / "python").exists()


def test_a_wrong_python_hash_unpacks_nothing(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(fetch, "download", lambda url: embed_zip())
    monkeypatch.setattr(fetch, "server_files_from_network", lambda: {"server.py": b"x"})
    monkeypatch.setattr(fetch, "SERVER_TREE_SHA256", fetch.tree_hash({"server.py": b"x"}))
    with pytest.raises(SystemExit) as stop:
        fetch.main(["--target", "windows-x64", "--python-sha256", "0" * 64, "--out", str(tmp_path / "out")])
    assert "mismatch" in str(stop.value)
    assert not (tmp_path / "out" / "python").exists()


def test_a_matching_hash_builds_the_whole_layout_and_a_manifest(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    archive = embed_zip()
    monkeypatch.setattr(fetch, "download", lambda url: archive)
    monkeypatch.setattr(fetch, "server_files_from_network", lambda: {"server.py": b"x", "web/a.js": b"y"})
    monkeypatch.setattr(fetch, "SERVER_TREE_SHA256", fetch.tree_hash({"server.py": b"x", "web/a.js": b"y"}))
    out = tmp_path / "out"
    (out / "bridge").mkdir(parents=True)
    (out / "bridge" / "earlier.py").write_text("x", encoding="utf-8")
    code = fetch.main(
        ["--target", "windows-x64", "--python-sha256", fetch.sha256_bytes(archive), "--out", str(out)]
    )
    assert code == 0
    assert (out / "server" / "server.py").read_bytes() == b"x"
    assert (out / "python" / "pythonw.exe").is_file()
    # The server finds the first two by name; the app names the third (pocket_server.rs).
    assert {path.name: path.read_bytes() for path in (out / "bridge").iterdir()} == {
        "mycmux_bridge.py": (ROOT / "skills/claude/mycmux-bridge/scripts/mycmux_bridge.py").read_bytes(),
        "mycmux_bridge_support.py": (ROOT / "skills/claude/mycmux-bridge/scripts/mycmux_bridge_support.py").read_bytes(),
        "mycmux_agent_cli.py": (ROOT / "scripts/mycmux_agent_cli.py").read_bytes(),
    }
    manifest = json.loads((out / "BUNDLE.json").read_text(encoding="utf-8"))
    assert manifest["target"] == "windows-x64"
    assert manifest["serverCommit"] == fetch.SERVER_COMMIT
    assert manifest["pythons"]["windows-x64"]["sha256"] == fetch.sha256_bytes(archive)
    assert manifest["pythons"]["windows-x64"]["folder"] == "python"


def test_a_server_tree_that_differs_from_the_pin_is_refused(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(fetch, "server_files_from_network", lambda: {"server.py": b"tampered"})
    with pytest.raises(SystemExit) as stop:
        fetch.main(["--target", "windows-x64", "--skip-python", "--out", str(tmp_path / "out")])
    assert "tree hash mismatch" in str(stop.value)
    assert not (tmp_path / "out" / "server").exists()


def test_a_local_python_file_is_used_without_downloading_but_still_checked(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    archive = embed_zip()
    downloads: list[str] = []
    monkeypatch.setattr(fetch, "download", lambda url: downloads.append(url) or b"")
    monkeypatch.setattr(fetch, "server_files_from_network", lambda: {"server.py": b"x"})
    monkeypatch.setattr(fetch, "SERVER_TREE_SHA256", fetch.tree_hash({"server.py": b"x"}))
    local = tmp_path / "python-3.14.11-embed-amd64.zip"
    local.write_bytes(archive)
    out = tmp_path / "out"
    # A file that does not match the pin is refused ...
    with pytest.raises(SystemExit) as stop:
        fetch.main(["--target", "windows-x64", "--python-file", str(local), "--out", str(out)])
    assert "mismatch" in str(stop.value)
    assert not (out / "python").exists()
    # ... one that matches is unpacked, and nothing was downloaded for it.
    code = fetch.main(
        ["--target", "windows-x64", "--python-file", str(local),
         "--python-sha256", fetch.sha256_bytes(archive), "--out", str(out)]
    )
    assert code == 0 and downloads == []
    assert (out / "python" / "pythonw.exe").is_file()
    manifest = json.loads((out / "BUNDLE.json").read_text(encoding="utf-8"))
    assert manifest["pythons"]["windows-x64"]["source"] == "file"
    assert manifest["pythons"]["windows-x64"]["version"] == fetch.PYTHON_VERSION


def test_a_mac_target_downloads_its_pinned_url_and_checks_its_pinned_hash(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    asked: list[str] = []
    monkeypatch.setattr(fetch, "download", lambda url: asked.append(url) or make_mac_tar())
    monkeypatch.setattr(fetch, "server_files_from_network", lambda: {"server.py": b"x"})
    monkeypatch.setattr(fetch, "SERVER_TREE_SHA256", fetch.tree_hash({"server.py": b"x"}))
    # The real pin does not match the stand-in archive: refused, nothing unpacked.
    with pytest.raises(SystemExit) as stop:
        fetch.main(["--target", "macos-arm64", "--out", str(tmp_path / "out")])
    assert "mismatch" in str(stop.value)
    assert asked == [fetch.PYTHON_MACOS_ARM64_URL]
    assert not (tmp_path / "out" / "python-arm64").exists()


def test_the_tauri_config_and_ignore_rules_match_the_layout() -> None:
    config = json.loads((ROOT / "src-tauri" / "tauri.conf.json").read_text(encoding="utf-8"))
    assert "resources/pocket/**/*" in config["bundle"]["resources"]
    ignore = (ROOT / ".gitignore").read_text(encoding="utf-8")
    assert "/src-tauri/resources/pocket/*" in ignore
    assert "!/src-tauri/resources/pocket/README.txt" in ignore
    # A build without the fetched files still has something for the glob to match.
    assert (ROOT / "src-tauri" / "resources" / "pocket" / "README.txt").is_file()


# ---- macOS ----------------------------------------------------------------


def make_mac_tar(
    name: str = "python/bin/python3", mode: int = 0o755, more: list[str] | None = None, links: dict[str, str] | None = None
) -> bytes:
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w:gz") as tf:
        for path in [name, *(more or [])]:
            info = tarfile.TarInfo(path)
            data = b"#!/bin/sh\n"
            info.size = len(data)
            info.mode = mode
            tf.addfile(info, io.BytesIO(data))
        for path, target in (links or {}).items():
            link = tarfile.TarInfo(path)
            link.type = tarfile.SYMTYPE
            link.linkname = target
            tf.addfile(link)
    return buffer.getvalue()


def test_a_mac_python_goes_into_its_own_folder_per_cpu_and_the_manifest_keeps_both(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    arm, intel = make_mac_tar(), make_mac_tar()
    monkeypatch.setattr(fetch, "server_files_from_network", lambda: {"server.py": b"x"})
    monkeypatch.setattr(fetch, "SERVER_TREE_SHA256", fetch.tree_hash({"server.py": b"x"}))
    out = tmp_path / "out"
    for target, archive in (("macos-arm64", arm), ("macos-x64", intel)):
        monkeypatch.setattr(fetch, "download", lambda url, archive=archive: archive)
        code = fetch.main(
            ["--target", target, "--python-url", "https://example.invalid/py.tar.gz",
             "--python-sha256", fetch.sha256_bytes(archive), "--out", str(out)]
        )
        assert code == 0
    assert (out / "python-arm64" / "bin" / "python3").is_file()
    assert (out / "python-x64" / "bin" / "python3").is_file()
    manifest = json.loads((out / "BUNDLE.json").read_text(encoding="utf-8"))
    assert sorted(manifest["pythons"]) == ["macos-arm64", "macos-x64"]


@pytest.mark.skipif(sys.platform == "win32", reason="Windows has no executable bit and needs a privilege for symbolic links")
def test_a_mac_python_carries_its_interpreter_once_as_an_executable_file(tmp_path: Path) -> None:
    destination = tmp_path / "python-arm64"
    links = {"python/bin/python3": "python3.14", "python/bin/python": "python3.14"}
    archive = make_mac_tar("python/bin/python3.14", links=links)
    fetch.unpack_python(archive, "py.tar.gz", "macos-arm64", destination)
    assert [path.name for path in (destination / "bin").iterdir()] == ["python3"]
    assert not (destination / "bin" / "python3").is_symlink()
    assert os.access(destination / "bin" / "python3", os.X_OK)
    assert "===== openssl-3 =====" in (destination / "LICENSE.parts.txt").read_text(encoding="utf-8")


def test_a_mac_python_leaves_out_what_the_server_never_loads(tmp_path: Path) -> None:
    kept = [
        "bin/python3", "lib/python3.14/LICENSE.txt", "lib/python3.14/lib-dynload/_ssl.cpython-314-darwin.so",
        "lib/python3.14/os.py",
    ]
    dropped = [
        "bin/pip3", "include/python3.14/Python.h", "share/man/man1/python3.14.1",
        "lib/itcl4.3.9/itcl.tcl", "lib/libpython3.14.dylib", "lib/libtcl9tk9.0.dylib", "lib/pkgconfig/python3.pc",
        "lib/tcl9.0/init.tcl", "lib/thread3.0.7/pkgIndex.tcl", "lib/tk9.0/tk.tcl",
        "lib/python3.14/config-3.14-darwin/Makefile", "lib/python3.14/ensurepip/__init__.py",
        "lib/python3.14/idlelib/idle.py", "lib/python3.14/lib-dynload/_tkinter.cpython-314-darwin.so",
        "lib/python3.14/site-packages/pip/__init__.py", "lib/python3.14/tkinter/__init__.py",
        "lib/python3.14/turtledemo/clock.py",
    ]
    destination = tmp_path / "python-arm64"
    archive = make_mac_tar(more=[f"python/{name}" for name in [*kept[1:], *dropped]])
    fetch.unpack_python(archive, "py.tar.gz", "macos-arm64", destination)
    left = sorted(path.relative_to(destination).as_posix() for path in destination.rglob("*") if path.is_file())
    assert left == sorted([*kept, "LICENSE.parts.txt"])


@pytest.mark.skipif(sys.platform == "win32", reason="Windows has no executable bit")
def test_a_mac_python_that_is_not_executable_is_refused(tmp_path: Path) -> None:
    with pytest.raises(SystemExit) as stop:
        fetch.unpack_python(make_mac_tar(mode=0o644), "py.tar.gz", "macos-arm64", tmp_path / "python-arm64")
    assert "not executable" in str(stop.value)


def test_a_mac_python_must_be_a_tar_gz(tmp_path: Path) -> None:
    with pytest.raises(SystemExit) as stop:
        fetch.unpack_python(make_zip({"python/bin/python3": b"x"}), "py.zip", "macos-arm64", tmp_path / "python-arm64")
    assert ".tar.gz" in str(stop.value)


def test_an_old_python_without_safe_extraction_stops_with_the_reason(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delattr(tarfile, "data_filter", raising=False)
    with pytest.raises(SystemExit) as stop:
        fetch.unpack_python(make_mac_tar(), "py.tar.gz", "macos-arm64", tmp_path / "python-arm64")
    assert "extraction filters" in str(stop.value)


def test_a_tar_that_climbs_out_of_its_folder_is_refused(tmp_path: Path) -> None:
    with pytest.raises(Exception):
        fetch.unpack_python(make_mac_tar(name="../escape.txt"), "py.tar.gz", "macos-arm64", tmp_path / "python-arm64")
    assert not (tmp_path / "escape.txt").exists()


def test_clean_removes_only_what_the_script_placed(tmp_path: Path) -> None:
    out = tmp_path / "pocket"
    for name in ("server", "bridge", "python", "python-arm64", "python-x64"):
        (out / name).mkdir(parents=True)
        (out / name / "f").write_text("x", encoding="utf-8")
    (out / "BUNDLE.json").write_text("{}", encoding="utf-8")
    (out / "README.txt").write_text("keep", encoding="utf-8")
    assert fetch.main(["--clean", "--out", str(out)]) == 0
    assert sorted(path.name for path in out.iterdir()) == ["README.txt"]


def test_the_build_scripts_clear_stale_files_and_name_each_mac_cpu() -> None:
    mac = (ROOT / "scripts" / "build-mac.sh").read_text(encoding="utf-8")
    assert "fetch_pocket_bundle.py --clean" in mac
    # A setting left over in the shell must not swap the pinned Python unnoticed.
    assert "PYTHON_URL" not in mac and "PYTHON_SHA256" not in mac
    assert "macos-arm64 macos-x64" in mac and "aarch64-apple-darwin) POCKET_TARGETS=(macos-arm64)" in mac
    windows = (ROOT / "scripts" / "release-local.ps1").read_text(encoding="utf-8-sig")
    assert '"scripts/fetch_pocket_bundle.py", "--clean"' in windows
