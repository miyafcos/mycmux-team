"""The committed tree passes the private release gate before any release step.

Every release runs this suite before it tags, so a private word committed to a
public-bound file stops the release here rather than at the mirror push, when
the tag and the updater feed would already be out. The public mirror carries
no policy directory, so there the check is skipped. A checkout that has the
folder but lacks a file the checks need fails instead of skipping (SK-r3-15).
"""
from __future__ import annotations

import os
from pathlib import Path
import subprocess
import sys

import pytest

ROOT = Path(__file__).resolve().parents[1]
POLICY = ROOT / "scripts" / "public_export"


@pytest.mark.skipif(not POLICY.is_dir(), reason="private release policy is not part of this checkout")
def test_head_export_passes_the_release_gate():
    assert (POLICY / "release_gate.txt").is_file(), "the policy folder exists but release_gate.txt is missing"
    result = subprocess.run(
        [sys.executable, str(ROOT / "scripts" / "public_export.py"), "--rev", "HEAD", "--check"],
        cwd=ROOT, capture_output=True, text=True, encoding="utf-8", timeout=600,
        env={**os.environ, "PYTHONDONTWRITEBYTECODE": "1", "PYTHONIOENCODING": "utf-8"},
    )
    # Locations are redacted; `python scripts/public_export.py --rev HEAD --check`
    # prints the same list locally.
    assert result.returncode == 0, result.stdout + result.stderr
    assert result.stdout.startswith("release gate PASS ")


@pytest.mark.skipif(not POLICY.is_dir(), reason="private release policy is not part of this checkout")
def test_private_pack_names_checks_pass():
    assert (POLICY / "test_pack_private_names.py").is_file(), (
        "the policy folder exists but test_pack_private_names.py is missing")
    # The names the bundled skills must not carry, and the scan of every public-bound
    # file for them, live in the private policy folder (SK-r2-09). Failure output lists
    # file paths and name numbers only.
    result = subprocess.run(
        [sys.executable, "-m", "pytest", "-q", "-p", "no:cacheprovider",
         str(POLICY / "test_pack_private_names.py")],
        cwd=ROOT, capture_output=True, text=True, encoding="utf-8", timeout=600,
        env={**os.environ, "PYTHONDONTWRITEBYTECODE": "1", "PYTHONIOENCODING": "utf-8"},
    )
    assert result.returncode == 0, result.stdout[-3000:] + result.stderr[-1000:]


def _scratch_checkout(root, *, policy_folder, policy_files=()):
    """A scratch checkout holding a copy of this file and, if asked, a policy folder with the given files."""
    (root / "tests").mkdir(parents=True)
    (root / "scripts").mkdir()
    (root / "tests" / "test_copy_of_the_gate.py").write_text(
        Path(__file__).read_text(encoding="utf-8"), encoding="utf-8")
    if policy_folder:
        policy = root / "scripts" / "public_export"
        policy.mkdir()
        for name in policy_files:
            (policy / name).write_text("", encoding="utf-8")
    return root


def _run_the_copy(root):
    return subprocess.run(
        [sys.executable, "-m", "pytest", "-q", "-p", "no:cacheprovider", "-rs", str(root / "tests"),
         "-k", "test_head_export_passes_the_release_gate or test_private_pack_names_checks_pass"],
        cwd=root, capture_output=True, text=True, encoding="utf-8", timeout=300,
        env={**os.environ, "PYTHONDONTWRITEBYTECODE": "1", "PYTHONIOENCODING": "utf-8"})


def test_sk_r3_15_a_checkout_without_the_policy_folder_skips_both_checks(tmp_path):
    result = _run_the_copy(_scratch_checkout(tmp_path / "public", policy_folder=False))
    assert result.returncode == 0 and "2 skipped" in result.stdout, result.stdout[-1500:]


def test_sk_r3_15_a_policy_folder_missing_the_name_test_or_the_rules_fails_instead_of_skipping(tmp_path):
    result = _run_the_copy(_scratch_checkout(tmp_path / "private", policy_folder=True))
    assert result.returncode == 1 and "2 failed" in result.stdout, result.stdout[-1500:]
    assert "release_gate.txt is missing" in result.stdout
    assert "test_pack_private_names.py is missing" in result.stdout
