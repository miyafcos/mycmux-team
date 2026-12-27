"""Windows で cargo のテストバイナリを manifest 付きで実行する。

`cargo test --release` を素で走らせると、テストが 1 行も走らないまま
STATUS_ENTRYPOINT_NOT_FOUND (0xc0000139) で落ちることがある。原因は test harness exe に
manifest が付かないこと: 依存クレートが comctl32 の TaskDialogIndirect を import する一方、
manifest 無しでは Common Controls v5.82 が解決され該当 entrypoint が存在しない。
製品 exe は tauri-build が manifest を埋めるので影響を受けない。

mt.exe で後から埋めても `cargo test` は再リンクのたびに剥がすため、ビルド (--no-run) と
実行を分離し、その間に manifest を埋め込む。リンカへ /MANIFEST:EMBED を渡す方法は
LNK1123 (COFF 変換失敗) を踏むうえ製品 exe のリンクにも影響するため採らない。

使い方:
    python scripts/run_windows_tests.py            # src-tauri でビルドから実行まで
    python scripts/run_windows_tests.py --manifest-dir <path>  # Cargo.toml のディレクトリを指定
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path

# Progress messages contain Japanese; a cp932 console would raise
# UnicodeEncodeError mid-run and abort the whole test pass.
for _stream in (sys.stdout, sys.stderr):
    if hasattr(_stream, "reconfigure"):
        _stream.reconfigure(encoding="utf-8", errors="replace")

REPO_ROOT = Path(__file__).resolve().parents[1]
MANIFEST = REPO_ROOT / "src-tauri" / "tests.manifest"
WINDOWS_KITS_BIN = Path(r"C:\Program Files (x86)\Windows Kits\10\bin")

# RAM gate: rustc release build peaks >2GB; this machine has BSOD 0x133 history
# under RAM exhaustion, and long-running production jobs may share the box.
# A small GitHub-hosted runner cannot reach the shared-machine threshold.
MIN_BUILD_RAM_GB = 8.0
RAM_LOG = REPO_ROOT / "run_windows_tests.log"
LOW_RAM_JOBS_GB = 12.0
RAM_POLL_SECONDS = 60
TEST_SUMMARY = re.compile(
    r"test result: (?:ok|FAILED)\. (\d+) passed; (\d+) failed; "
    r"\d+ ignored; \d+ measured; \d+ filtered out(?:; finished in .+)?"
)


def build_memory_gb() -> tuple[float, float] | None:
    """空きメモリと総メモリ (GiB)。取得できなければ None。"""
    if sys.platform == "darwin":
        try:
            pressure = subprocess.check_output(
                ["/usr/bin/memory_pressure"], text=True, timeout=30
            )
            total = subprocess.check_output(
                ["/usr/sbin/sysctl", "-n", "hw.memsize"], text=True, timeout=30
            ).strip()
        except (OSError, subprocess.SubprocessError):
            return None
        free = re.search(r"System-wide memory free percentage:\s*(\d+)%", pressure)
        if not free or int(free[1]) > 100 or not total.isdecimal() or int(total) == 0:
            return None
        total_gib = int(total) / 1024**3
        return total_gib * int(free[1]) / 100, total_gib
    if os.name != "nt":
        return None
    import ctypes

    class MEMORYSTATUSEX(ctypes.Structure):
        _fields_ = [
            ("dwLength", ctypes.c_ulong),
            ("dwMemoryLoad", ctypes.c_ulong),
            ("ullTotalPhys", ctypes.c_ulonglong),
            ("ullAvailPhys", ctypes.c_ulonglong),
            ("ullTotalPageFile", ctypes.c_ulonglong),
            ("ullAvailPageFile", ctypes.c_ulonglong),
            ("ullTotalVirtual", ctypes.c_ulonglong),
            ("ullAvailVirtual", ctypes.c_ulonglong),
            ("ullAvailExtendedVirtual", ctypes.c_ulonglong),
        ]

    stat = MEMORYSTATUSEX()
    stat.dwLength = ctypes.sizeof(MEMORYSTATUSEX)
    if not ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(stat)):
        return None
    return stat.ullAvailPhys / 1024**3, stat.ullTotalPhys / 1024**3


def log_build_ram(message: str) -> None:
    line = f"{time.strftime('%Y-%m-%d %H:%M:%S')} RAM gate: {message}"
    with RAM_LOG.open("a", encoding="utf-8", newline="\n") as stream:
        print(line, file=stream)
    print(line, flush=True)


def wait_for_build_ram(*, limit_jobs: bool = True) -> list[str]:
    """空きRAMを確認できるまで待つ。既定の最大待ち時間は 120 分。"""
    max_wait_min = float(os.environ.get("MYCMUX_RAM_GATE_MAX_WAIT_MIN", "120"))
    deadline = time.monotonic() + max_wait_min * 60
    hosted = os.environ.get("GITHUB_ACTIONS") == "true" and os.environ.get("RUNNER_ENVIRONMENT") == "github-hosted"
    while True:
        avail, total = build_memory_gb() or (None, None)
        free = "不明" if avail is None else f"{int(avail * 10) / 10:.1f}GB"
        if avail is not None and avail >= MIN_BUILD_RAM_GB:
            log_build_ram(f"空き {free}。ビルドを開始します。")
            break
        if hosted and avail is not None and total is not None and 0 < total <= MIN_BUILD_RAM_GB:
            log_build_ram(
                f"github-hosted の総メモリが {total:.1f} GiB で空き {MIN_BUILD_RAM_GB} GiB を確保できないため、"
                f"待たずにビルドを開始します（空き {free}）。"
            )
            break
        if time.monotonic() >= deadline:
            message = (
                f"空きRAM {free} のためビルドを中止しました "
                f"({max_wait_min:.0f}分待機後)。{MIN_BUILD_RAM_GB}GB 以上になったら再実行してください。"
            )
            log_build_ram(message)
            sys.exit(message)
        log_build_ram(
            f"空き {free}。ビルドを開始していません。{MIN_BUILD_RAM_GB}GB 以上になったら開始します。"
            f"次の確認は {RAM_POLL_SECONDS} 秒後です。"
        )
        time.sleep(RAM_POLL_SECONDS)
    if limit_jobs and avail < LOW_RAM_JOBS_GB:
        print(f"RAM gate: 空き {avail:.1f}GB < {LOW_RAM_JOBS_GB}GB — cargo -j 1 で実行", flush=True)
        return ["-j", "1"]
    return []


def find_mt_exe() -> Path | None:
    """一番新しい SDK の mt.exe を返す。見つからなければ None。"""
    if not WINDOWS_KITS_BIN.is_dir():
        return None
    candidates = sorted(WINDOWS_KITS_BIN.glob("*/x64/mt.exe"))
    return candidates[-1] if candidates else None


def build_test_binaries(manifest_dir: Path) -> list[Path]:
    """cargo test --no-run を走らせ、生成された test exe の一覧を返す。"""
    extra_args = wait_for_build_ram()
    proc = subprocess.run(
        ["cargo", "test", "--release", "--no-run", "--message-format=json", *extra_args],
        cwd=manifest_dir,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    sys.stderr.write(proc.stderr)
    if proc.returncode != 0:
        sys.exit(f"cargo test --no-run failed with exit code {proc.returncode}")
    return collect_executables(proc.stdout)


def collect_executables(stdout: str) -> list[Path]:
    """テストハーネスだけを拾う。

    `cargo test --no-run` は example / bin もビルドするので executable が生えるが、
    それらは走らせてはいけない (例: examples/oauth_probe は標準入力を待つ対話プログラム)。
    テストとしてビルドされたものだけ profile.test が true になるのでそれで絞る。
    """
    executables: list[Path] = []
    for line in stdout.splitlines():
        line = line.strip()
        if not line.startswith("{"):
            continue
        try:
            message = json.loads(line)
        except json.JSONDecodeError:
            continue
        executable = message.get("executable")
        is_test = (message.get("profile") or {}).get("test") is True
        if executable and is_test:
            executables.append(Path(executable))
    return executables


def embed_manifest(exe: Path, mt_exe: Path) -> None:
    proc = subprocess.run(
        [str(mt_exe), "-manifest", str(MANIFEST), f"-outputresource:{exe};#1"],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    if proc.returncode != 0:
        sys.exit(f"mt.exe failed for {exe.name}:\n{proc.stdout}\n{proc.stderr}")


def run_test_binary(exe: Path) -> tuple[int, tuple[int, int] | None]:
    totals = None
    failed = 0
    with subprocess.Popen(
        [str(exe)],
        stdout=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        errors="replace",
    ) as proc:
        assert proc.stdout is not None
        for line in proc.stdout:
            print(line, end="", flush=True)
            summary = TEST_SUMMARY.fullmatch(line.rstrip("\r\n"))
            if summary:
                failed = max(failed, int(summary[2]))
                totals = (int(summary[1]), failed)
        return proc.wait(), totals


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--manifest-dir",
        default=str(REPO_ROOT / "src-tauri"),
        help="cargo を走らせるディレクトリ (既定: src-tauri)",
    )
    parser.add_argument("--wait-for-build-ram", action="store_true",
                        help="Mac で外部の cargo test を始める前に空きメモリを確認する")
    args = parser.parse_args()

    if sys.platform == "darwin":
        extra = wait_for_build_ram(limit_jobs=not args.wait_for_build_ram)
        if args.wait_for_build_ram:
            return 0
        return subprocess.run(["cargo", "test", "--release", *extra], cwd=args.manifest_dir).returncode
    if args.wait_for_build_ram:
        parser.error("--wait-for-build-ram requires macOS")

    if os.name != "nt":
        # 非 Windows では素の cargo test で十分 (manifest は Windows 固有の話)
        return subprocess.run(["cargo", "test", "--release"], cwd=args.manifest_dir).returncode

    if not MANIFEST.is_file():
        sys.exit(f"manifest not found: {MANIFEST}")

    executables = build_test_binaries(Path(args.manifest_dir))
    if not executables:
        sys.exit("no test executables were produced by cargo test --no-run")

    mt_exe = find_mt_exe()
    if mt_exe is None:
        sys.exit(f"mt.exe not found under {WINDOWS_KITS_BIN}")
    print(f"using {mt_exe}", flush=True)

    failed: list[str] = []
    tests_run = 0
    has_lib_summary = False
    for exe in executables:
        if not exe.is_file():
            failed.append(f"{exe} (missing)")
            continue
        embed_manifest(exe, mt_exe)
        print(f"\n=== running {exe.name} ===", flush=True)
        # cargo を介さず直接実行する (cargo test 経由だと再リンクで manifest が剥がれる)
        code, totals = run_test_binary(exe)
        if totals is not None:
            tests_run += sum(totals)
            has_lib_summary |= exe.stem.partition("-")[0] == "mycmux_lib"
        if code != 0:
            failed.append(f"{exe.name} (exit {code})")
        elif totals is not None and totals[1] > 0:
            failed.append(f"{exe.name} (summary reports {totals[1]} failed)")

    if tests_run == 0:
        failed.append("no Rust tests ran")
    if not has_lib_summary:
        failed.append("missing mycmux_lib test summary")
    if failed:
        print("\nFAILED: " + ", ".join(failed), file=sys.stderr)
        return 1
    print(f"\nall {len(executables)} test binaries passed ({tests_run} Rust tests ran)", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
