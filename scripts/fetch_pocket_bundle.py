#!/usr/bin/env python3
"""Fetch what mycmux bundles for the phone app ("ポケット") into src-tauri/resources/pocket/.

Layout written (all of it is git-ignored; only README.txt is tracked):

    src-tauri/resources/pocket/
        BUNDLE.json     what was fetched (server commit, tree hash, python version, target)
        server/         the Pocket server (public repo pocket-mycmux-oss, pinned commit)
        bridge/         this checkout's scripts with which the server reads and answers Claude's questions
        python/         a private Python on Windows (python.org embeddable zip)
        python-arm64/   a private Python on a Mac with Apple silicon
        python-x64/     a private Python on an Intel Mac (a universal app carries both;
                        the app picks the one that matches the CPU it runs on)

Usage (run from anywhere; release scripts call it before `tauri build`):

    python scripts/fetch_pocket_bundle.py --target windows-x64
    python scripts/fetch_pocket_bundle.py --target macos-arm64
    python scripts/fetch_pocket_bundle.py --target windows-x64 --python-file C:/path/python-3.14.11-embed-amd64.zip
    python scripts/fetch_pocket_bundle.py --target windows-x64 --server-from <clone> --skip-python
    python scripts/fetch_pocket_bundle.py --target windows-x64 --print-sha256   # download only, print hash
    python scripts/fetch_pocket_bundle.py --clean                               # remove what an earlier run placed

Nothing here installs a package: the standard library does the downloading,
hash checking and unpacking. Every download is checked against a pinned SHA-256
and the script stops when a pin is empty (see PYTHON_SHA256 below).

Checked with the real bundle (2026-12-19, Windows): the embeddable 3.14.11 with
the launcher the app writes starts the server, answers `/pocket/api/hello`,
shows JST, writes only under the state folder, and ends when the launcher's
standard input is closed. The Mac archives were unpacked and the server started
on a Mac (see the plan document).
"""

from __future__ import annotations

import argparse
import hashlib
import io
import json
import os
import shutil
import subprocess
import sys
import tarfile
import tempfile
import urllib.request
import zipfile
from pathlib import Path, PurePosixPath

REPO_ROOT = Path(__file__).resolve().parents[1]
BUNDLE_ROOT = REPO_ROOT / "src-tauri" / "resources" / "pocket"

# --- the server --------------------------------------------------------------

SERVER_REPO = "miyafcos/pocket-mycmux-oss"
# A commit of the public mirror's main. A new one must be published there first:
# the build downloads it from GitHub.
SERVER_COMMIT = "c7b8ca6a9814d62a6c15452f9eb5fcd83c2e5e15"
# SHA-256 over the files that end up in server/ (see tree_hash). A zip's own
# bytes are not stable (GitHub may re-compress), the files in it are.
SERVER_TREE_SHA256 = "e99d324c1de3cc7177ddfc23d5bb031edee04179d43a95fa5f78d87c780ed5b9"
SERVER_ZIP_URL = f"https://github.com/{SERVER_REPO}/archive/{SERVER_COMMIT}.zip"
# Not shipped: tests need dev tools, the rest is repo housekeeping.
SERVER_EXCLUDE_PREFIXES = ("tests/", ".git", "pytest.ini")

# --- Python ------------------------------------------------------------------

PYTHON_VERSION = "3.14.11"
PYTHON_WINDOWS_URL = f"https://www.python.org/ftp/python/{PYTHON_VERSION}/python-{PYTHON_VERSION}-embed-amd64.zip"
# macOS has no embeddable build from python.org: the Mac Pythons are the
# "install_only_stripped" builds of python-build-standalone (a .tar.gz keeps the
# executable bits and the symbolic links a Python needs, with a top-level
# `python/` folder whose `bin/python3` runs, built for the CPU of that target).
# A universal app is built by running this script once per Mac target.
PBS_RELEASE = "20261215"
_PBS_BASE = "https://github.com/astral-sh/python-build-standalone/releases/download/" + PBS_RELEASE
PYTHON_MACOS_ARM64_URL = (
    f"{_PBS_BASE}/cpython-{PYTHON_VERSION}%2B{PBS_RELEASE}-aarch64-apple-darwin-install_only_stripped.tar.gz"
)
PYTHON_MACOS_X64_URL = (
    f"{_PBS_BASE}/cpython-{PYTHON_VERSION}%2B{PBS_RELEASE}-x86_64-apple-darwin-install_only_stripped.tar.gz"
)

# SHA-256 of each Python archive. Windows: the value python.org publishes on
# https://www.python.org/downloads/release/python-31411/ . Mac: the value in the
# SHA256SUMS of the python-build-standalone release above. Checked 2026-12-19
# against the downloaded files. An empty pin makes the script refuse to unpack
# anything for that target.
PYTHON_SHA256 = {
    "windows-x64": "52b9775fe08eb7344068fb2ea161482cd78fdccbbe921603271cd60aaaec5964",
    "macos-arm64": "31560ea435133f1f81691492e56a84471e618ce242a835eb87e24c79c57c993c",
    "macos-x64": "9e108fdb39f20ebcd1e618c3ece8d34e9b98731429e5f81729c867e94604b191",
}
PYTHON_URL = {
    "windows-x64": PYTHON_WINDOWS_URL,
    "macos-arm64": PYTHON_MACOS_ARM64_URL,
    "macos-x64": PYTHON_MACOS_X64_URL,
}

TARGETS = tuple(PYTHON_SHA256)

# The "install_only" archives leave out the licences of the parts built into
# them (OpenSSL and others), so this copy goes next to each Mac Python. Take it
# again from the "full" archive when PBS_RELEASE changes.
MACOS_LICENSES = Path(__file__).with_name("python_macos_licenses.txt")

# Left out of the Mac Pythons, because every Mac update carries both of them:
# IDLE, Tk and pip, the C headers, and the shared library that bin/python3 does
# not use. The server loads none of it.
MACOS_UNUSED = (
    "include", "share", "lib/pkgconfig", "lib/libpython*", "lib/*tcl*", "lib/tk*", "lib/thread*",
    "lib/python3.*/config-*", "lib/python3.*/ensurepip", "lib/python3.*/idlelib", "lib/python3.*/site-packages/*",
    "lib/python3.*/tkinter", "lib/python3.*/turtledemo", "lib/python3.*/lib-dynload/_tkinter.*",
)

# Where each target's Python is placed (the app looks for these names).
PYTHON_DIR = {"windows-x64": "python", "macos-arm64": "python-arm64", "macos-x64": "python-x64"}
# Without these the phone can neither answer a question nor switch the model or
# the effort. They live in this repository: the server's own has another licence.
BRIDGE_FILES = (
    "skills/claude/mycmux-bridge/scripts/mycmux_bridge.py",
    "skills/claude/mycmux-bridge/scripts/mycmux_bridge_support.py",
    "scripts/mycmux_agent_cli.py",
)
# Everything this script places under the bundle folder (README.txt is not ours).
PLACED = ("server", "bridge", "BUNDLE.json", *PYTHON_DIR.values())


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def tree_hash(files: dict[str, bytes]) -> str:
    """Hash of a folder's content: path and content hash of every file, sorted."""
    digest = hashlib.sha256()
    for name in sorted(files):
        digest.update(name.encode("utf-8") + b"\0" + sha256_bytes(files[name]).encode("ascii") + b"\n")
    return digest.hexdigest()


def excluded(name: str) -> bool:
    return name.startswith(SERVER_EXCLUDE_PREFIXES)


def files_from_zip(data: bytes, strip_top_folder: bool) -> dict[str, bytes]:
    """The shipped files of a repo zip, keyed by posix path relative to the repo root."""
    files: dict[str, bytes] = {}
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        for info in archive.infolist():
            if info.is_dir():
                continue
            parts = PurePosixPath(info.filename).parts
            if strip_top_folder:
                parts = parts[1:]
            if not parts or ".." in parts or PurePosixPath(*parts).is_absolute():
                raise SystemExit(f"unsafe path in the server archive: {info.filename!r}")
            name = "/".join(parts)
            if excluded(name):
                continue
            files[name] = archive.read(info)
    return files


def server_files_from_clone(clone: Path) -> dict[str, bytes]:
    """Read the pinned commit out of a local clone (development shortcut)."""
    head = subprocess.run(
        ["git", "-C", str(clone), "rev-parse", "HEAD"], capture_output=True, text=True, check=True
    ).stdout.strip()
    if head != SERVER_COMMIT:
        raise SystemExit(f"{clone} is at {head}, the pinned server commit is {SERVER_COMMIT}")
    # `git archive` applies core.autocrlf: without these two settings a Windows
    # clone writes CRLF and hashes differently from GitHub's zip.
    archive = subprocess.run(
        ["git", "-C", str(clone), "-c", "core.autocrlf=false", "-c", "core.eol=lf",
         "archive", "--format=zip", SERVER_COMMIT], capture_output=True, check=True
    ).stdout
    return files_from_zip(archive, strip_top_folder=False)


def download(url: str) -> bytes:
    request = urllib.request.Request(url, headers={"User-Agent": "mycmux-fetch-pocket-bundle"})
    with urllib.request.urlopen(request, timeout=120) as response:  # noqa: S310 - fixed https URLs
        return response.read()


def server_files_from_network() -> dict[str, bytes]:
    return files_from_zip(download(SERVER_ZIP_URL), strip_top_folder=True)


def write_files(destination: Path, files: dict[str, bytes]) -> None:
    if destination.exists():
        shutil.rmtree(destination)
    for name, data in files.items():
        target = destination / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)


def patch_pth(python_dir: Path) -> list[str]:
    """Let the embeddable Python import the server's sibling modules.

    A `python3XX._pth` file switches Python into isolated mode: the folder of
    the script is no longer put on sys.path, so `import mycmux_socket` from
    server.py would fail. Entries are relative to the _pth file, so
    `../server` is the folder next to `python/`.
    """
    changed = []
    for pth in sorted(python_dir.glob("python*._pth")):
        lines = pth.read_text(encoding="utf-8").splitlines()
        if "../server" not in [line.strip() for line in lines]:
            # Before any comment block, after the zip and ".".
            index = next((i for i, line in enumerate(lines) if line.strip().startswith("#")), len(lines))
            lines.insert(index, "../server")
            pth.write_text("\n".join(lines) + "\n", encoding="utf-8")
        changed.append(pth.name)
    return changed


def trim_macos_python(python_dir: Path) -> None:
    """Drop MACOS_UNUSED and leave the interpreter in bin/ once, as a file.

    Tauri copies what a symbolic link points to, so each other name for the
    interpreter would add another 12 MB to the app.
    """
    for pattern in MACOS_UNUSED:
        for path in list(python_dir.glob(pattern)):
            if path.is_dir():
                shutil.rmtree(path)
            else:
                path.unlink()
    folder = python_dir / "bin"
    python3 = folder / "python3"
    python3.resolve().replace(python3)
    for path in folder.iterdir():
        if path != python3:
            path.unlink()


def unpack_python(archive: bytes, name: str, target: str, destination: Path) -> None:
    if destination.exists():
        shutil.rmtree(destination)
    destination.mkdir(parents=True)
    if target == "windows-x64":
        with zipfile.ZipFile(io.BytesIO(archive)) as zf:
            zf.extractall(destination)
        if not patch_pth(destination):
            raise SystemExit("the embeddable Python has no python*._pth; the layout changed")
        if not (destination / "pythonw.exe").is_file():
            raise SystemExit("pythonw.exe is missing from the Python archive")
        return
    # macOS: a .tar.gz holding python/bin/python3. A zip would lose the
    # executable bits and the symbolic links.
    if not name.endswith((".tar.gz", ".tgz")):
        raise SystemExit("the macOS Python archive must be a .tar.gz")
    if not hasattr(tarfile, "data_filter"):
        raise SystemExit(
            "this Python's tarfile cannot extract safely (no extraction filters); "
            "use Python 3.12 or newer, or a patched 3.9/3.10/3.11, to run this script"
        )
    with tempfile.TemporaryDirectory() as scratch:
        scratch_path = Path(scratch)
        with tarfile.open(fileobj=io.BytesIO(archive), mode="r:gz") as tf:
            tf.extractall(scratch_path, filter="data")
        inner = scratch_path / "python"
        python3 = inner / "bin" / "python3"
        if not python3.is_file():
            raise SystemExit("the Python archive has no python/bin/python3")
        if not os.access(python3, os.X_OK):
            raise SystemExit("python/bin/python3 is not executable in the archive")
        trim_macos_python(inner)
        shutil.rmtree(destination)
        shutil.copytree(inner, destination, symlinks=True)
    shutil.copyfile(MACOS_LICENSES, destination / "LICENSE.parts.txt")


def clean(out: Path) -> list[str]:
    """Remove what an earlier run placed, and only that."""
    removed = []
    for name in PLACED:
        path = out / name
        if path.is_dir():
            shutil.rmtree(path)
        elif path.exists():
            path.unlink()
        else:
            continue
        removed.append(name)
    return removed


def write_manifest(out: Path, manifest: dict) -> None:
    """BUNDLE.json keeps one `pythons` entry per target, so a second run (the
    other Mac architecture) adds to the first instead of replacing it."""
    path = out / "BUNDLE.json"
    try:
        previous = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        previous = {}
    pythons = previous.get("pythons") if isinstance(previous.get("pythons"), dict) else {}
    if manifest.get("python"):
        pythons[manifest["target"]] = manifest.pop("python")
    manifest.pop("python", None)
    manifest["pythons"] = pythons
    path.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--target", choices=TARGETS)
    parser.add_argument("--clean", action="store_true", help="remove the server and Pythons an earlier run placed, then stop")
    parser.add_argument("--server-from", type=Path, help="copy the pinned server commit from a local clone instead of downloading it")
    parser.add_argument("--skip-python", action="store_true", help="do not fetch Python (development: server only)")
    parser.add_argument("--python-url", help="override the pinned Python archive URL (a mirror; the hash is still checked)")
    parser.add_argument("--python-sha256", help="override the pinned SHA-256 of the Python archive")
    parser.add_argument(
        "--python-file", type=Path,
        help="use this local copy of the Python archive instead of downloading it (the SHA-256 is checked just the same)",
    )
    parser.add_argument("--print-sha256", action="store_true", help="download the Python archive, print its SHA-256 and stop")
    parser.add_argument("--out", type=Path, default=BUNDLE_ROOT, help=argparse.SUPPRESS)
    args = parser.parse_args(argv)
    if args.clean:
        print("removed: " + (", ".join(clean(args.out)) or "nothing"))
        return 0
    if not args.target:
        parser.error("--target is required")

    python_url = args.python_url or PYTHON_URL[args.target]
    python_sha = (args.python_sha256 or PYTHON_SHA256[args.target]).lower()

    if args.print_sha256:
        if args.python_file:
            print(sha256_bytes(args.python_file.read_bytes()))
            return 0
        if not python_url:
            raise SystemExit(f"no Python URL for {args.target}; pass --python-url")
        print(sha256_bytes(download(python_url)))
        return 0

    manifest: dict[str, str] = {"target": args.target, "serverCommit": SERVER_COMMIT}

    files = server_files_from_clone(args.server_from) if args.server_from else server_files_from_network()
    actual_tree = tree_hash(files)
    if actual_tree != SERVER_TREE_SHA256:
        raise SystemExit(f"server tree hash mismatch: expected {SERVER_TREE_SHA256}, got {actual_tree}")
    write_files(args.out / "server", files)
    manifest["serverTreeSha256"] = actual_tree
    print(f"server: {len(files)} files, tree {actual_tree[:12]}")
    write_files(args.out / "bridge", {Path(name).name: (REPO_ROOT / name).read_bytes() for name in BRIDGE_FILES})

    if not args.skip_python:
        if not python_url and not args.python_file:
            raise SystemExit(f"no Python URL for {args.target}; pass --python-url or --python-file")
        if not python_sha:
            raise SystemExit(
                f"the SHA-256 of the Python archive for {args.target} is not pinned; "
                "pass --python-sha256 (see --print-sha256)"
            )
        archive = args.python_file.read_bytes() if args.python_file else download(python_url)
        if sha256_bytes(archive) != python_sha:
            raise SystemExit("Python archive SHA-256 mismatch; nothing was unpacked")
        source_name = args.python_file.name if args.python_file else python_url.rsplit("/", 1)[-1]
        unpack_python(archive, source_name, args.target, args.out / PYTHON_DIR[args.target])
        manifest["python"] = {
            "url": python_url,
            "sha256": python_sha,
            "version": PYTHON_VERSION,
            "source": "file" if args.python_file else "url",
            "folder": PYTHON_DIR[args.target],
        }
        print(f"python: unpacked {source_name} into {PYTHON_DIR[args.target]}/")

    write_manifest(args.out, manifest)
    return 0


if __name__ == "__main__":
    sys.exit(main())
