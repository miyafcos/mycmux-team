"""Privacy invariants for the synthetic live-tail display clocks."""
import json
from pathlib import Path
import re

import pytest


ROOT = Path(__file__).resolve().parents[1]


CLOCK_MARKER = re.compile(
    r"(?:\bdone |• )(?P<stamp>(?:(?:Yesterday|[A-Z][a-z]{2} \d{1,2}) at )?"
    r"(?P<hour>\d\d):(?P<minute>\d\d))(?![\d:])"
)


def clock_minutes(match):
    hour, minute = int(match["hour"]), int(match["minute"])
    assert 0 <= hour < 24 and 0 <= minute < 60, "invalid display clock"
    return hour * 60 + minute


def test_distinct_clock_observations_use_distinct_gaps():
    clocks = set()
    for name in ("recording.json", "screens2141.json"):
        data = json.loads((ROOT / "tests/fixtures/liveTail" / name).read_bytes())
        for seat in data["seats"]:
            for observation in seat["rounds"]:
                rows = {row.strip() for row in observation["rows"]}
                for row in rows:
                    for match in CLOCK_MARKER.finditer(row):
                        minutes = clock_minutes(match)
                        if " at " not in match["stamp"]:
                            clocks.add(minutes)
                expected = observation.get("expected")
                if expected is None:
                    continue
                marker = expected["marker"] or ""
                stamps = [match["stamp"] for match in CLOCK_MARKER.finditer(marker)]
                if stamps or expected["doneAt"]:
                    assert stamps == [expected["doneAt"]], "marker and doneAt clocks differ"
                    assert marker.strip() in rows, "expected marker differs from the recorded row"
                for row in expected["rows"]:
                    if CLOCK_MARKER.search(row):
                        assert row.strip() in rows, "expected clock row differs from the recorded row"

    # The long Codex completion occurs in the TypeScript input and the
    # completion-marker cases, without a matching observation in the JSON.
    source = (ROOT / "tests/unit/liveTailTabRows.test.ts").read_text(encoding="utf-8")
    copies = {}
    for literal in re.findall(r'"(?:[^"\\\n]|\\.)*"', source):
        if not CLOCK_MARKER.search(literal):
            continue
        row = json.loads(literal).strip()
        match = CLOCK_MARKER.search(row)
        prefix = row[:match.start("stamp")]
        copies.setdefault(prefix, []).append(clock_minutes(match))
    for values in copies.values():
        assert len(set(values)) == 1, "TypeScript copies of one completion clock disagree"
    long_codex = [clock for prefix, values in copies.items()
                  if re.fullmatch(r"Worked for \d+h \d+m \d+s • ", prefix)
                  for clock in values]
    assert len(long_codex) == 2, "the TypeScript-only clock must be checked in both cases"
    assert long_codex[0] not in clocks, "the TypeScript-only clock must be distinct"
    clocks.add(long_codex[0])

    ordered = sorted(clocks)
    assert len(ordered) == 28, "all 28 display clocks must be checked"
    gaps = [b - a for a, b in zip(ordered, ordered[1:])]
    assert len(set(gaps)) == 27, "the 27 display-clock increments must be distinct"

def test_consecutive_recording_timers_increase():
    data = json.loads((ROOT / "tests/fixtures/liveTail/recording.json").read_bytes())
    duration = re.compile(r"\b(?:(\d+)m )?(\d+)s\b")
    for seat, row, first, last in [(0, 30, 15, 19), (1, 33, 6, 10), (2, 11, 31, 32), (2, 3, 32, 33)]:
        screens = [obs["rows"][row] for obs in data["seats"][seat]["rounds"][first:last + 1]]
        timers = [duration.search(line) for line in screens]
        assert all(timers)
        # Spinner frames and hook-progress details can change within one task.
        titles = {re.split(r" \(| · ", line, maxsplit=1)[0].lstrip(" ✻✶✢●") for line in screens}
        assert len(titles) == 1, f"task changed for seat {seat}, rounds {first}-{last}"
        seconds = [int(match[1] or 0) * 60 + int(match[2]) for match in timers]
        assert all(a < b for a, b in zip(seconds, seconds[1:])), f"timer reversed for seat {seat}, rounds {first}-{last}"


@pytest.mark.parametrize("corruption", ["ts-copy", "expected-marker", "invalid-clock"])
def test_display_clock_contract_rejects_a_corrupted_copy(tmp_path, monkeypatch, corruption):
    inputs = [
        Path("tests/fixtures/liveTail/recording.json"),
        Path("tests/fixtures/liveTail/screens2141.json"),
        Path("tests/unit/liveTailTabRows.test.ts"),
    ]
    for path in inputs:
        target = tmp_path / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes((ROOT / path).read_bytes())

    if corruption == "expected-marker":
        target = tmp_path / inputs[1]
        data = json.loads(target.read_bytes())
        for seat in data["seats"]:
            for observation in seat["rounds"]:
                marker = observation["expected"]["marker"] or ""
                if re.search(r"\bdone \d\d:\d\d", marker):
                    observation["expected"]["marker"] = re.sub(
                        r"(?<=\bdone )\d\d:\d\d",
                        lambda m: "00:00" if m[0] != "00:00" else "00:01",
                        marker,
                    )
                    break
            else:
                continue
            break
        else:
            pytest.fail("no expected-marker fixture")
        target.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
    else:
        target = tmp_path / inputs[2]
        data = target.read_text(encoding="utf-8")
        pattern = r"(Worked for \d+h \d+m \d+s • )(\d\d:\d\d)"
        count, time = (1, "00:00") if corruption == "ts-copy" else (2, "24:00")
        data, actual = re.subn(pattern, lambda m: m[1] + time, data, count=count)
        assert actual == count
        target.write_text(data, encoding="utf-8")

    monkeypatch.setitem(test_distinct_clock_observations_use_distinct_gaps.__globals__, "ROOT", tmp_path)
    with pytest.raises(AssertionError):
        test_distinct_clock_observations_use_distinct_gaps()
