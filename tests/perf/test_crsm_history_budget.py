"""Compare the same history search in two builds, using measured deltas in MB and ms."""

import argparse
import math


def overruns(baseline_mb, baseline_ms, view_mb, key_ms, retained_mb):
    if not all(math.isfinite(value) for value in (baseline_mb, baseline_ms, view_mb, key_ms, retained_mb)):
        raise ValueError("Use finite measurements")
    if baseline_mb <= 0 or baseline_ms <= 0 or key_ms <= 0:
        raise ValueError("Measure a positive baseline and key-to-paint time")
    limits = (
        ("WebView growth (MB)", view_mb, 2 * baseline_mb),
        ("Key to updated list (ms)", key_ms, 2 * baseline_ms),
        ("Backend growth after closing (MB)", retained_mb, 30),
    )
    return [f"{name} {value:g} exceeds {limit:g}" for name, value, limit in limits if value > limit]


def test_history_search_limits_include_the_boundary():
    # Synthetic inputs, independent of the machine running this test.
    assert not overruns(12, 8, 24, 16, 30)
    assert len(overruns(12, 8, 24.1, 16, 30)) == 1
    assert len(overruns(12, 8, 24, 16.1, 30)) == 1
    assert len(overruns(12, 8, 24, 16, 30.1)) == 1
    assert len(overruns(10, 6, 24, 16, 31)) == 3


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--baseline", nargs=2, required=True, type=float, metavar=("VIEW_MB", "KEY_MS"))
    parser.add_argument("--trial", nargs=3, required=True, type=float, metavar=("VIEW_MB", "KEY_MS", "RETAINED_MB"))
    args = parser.parse_args()
    failed = overruns(*args.baseline, *args.trial)
    if failed:
        raise SystemExit("\n".join(failed))
    print("History search is within all three limits.")
