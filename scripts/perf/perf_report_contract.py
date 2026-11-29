"""Validation shared by the Windows producer and the published report tests."""

import base64
import json
import re
import sys


NUMBER = (int, float)
SCALAR_PATH = object()
OPTIONAL_PATH = object()
EXECUTABLE_HASH = object()
DELTAS = dict(
    cpu_delta_seconds=NUMBER, working_set_delta_bytes=int,
)
CPU = dict(
    **DELTAS, duration_seconds=NUMBER, cpu_percent_one_core=NUMBER,
    cpu_percent_all_cores=NUMBER,
)
APP = dict(product_name=str, identifier=str, config_path=SCALAR_PATH)
DATA = dict(path=SCALAR_PATH, exists=bool)
SNAPSHOT = dict(
    timestamp=str, pid=int, process_name=str, path=OPTIONAL_PATH, sha256=EXECUTABLE_HASH,
    total_processor_seconds=NUMBER, working_set_bytes=int, private_memory_bytes=int,
    main_window_handle=int, responding=bool, start_time=(str, type(None)),
)
MEASUREMENT = dict(label=str, kind=str, before=SNAPSHOT)
MEASUREMENT_SCHEMAS = {
    ("process_delta", None): dict(
        **MEASUREMENT, **CPU, after=SNAPSHOT, working_set_before_bytes=int,
        working_set_after_bytes=int, private_memory_before_bytes=int, private_memory_after_bytes=int,
    ),
    ("ui_key_probe", "ok"): dict(
        **MEASUREMENT, **DELTAS, after=SNAPSHOT, status=str, keys=str, settle_ms=int, elapsed_ms=NUMBER,
    ),
    ("ui_key_probe", "skipped"): dict(**MEASUREMENT, status=str, keys=str, reason=str),
    ("scroll_probe", "ok"): dict(
        **MEASUREMENT, **CPU, after=SNAPSHOT, status=str, key=str, keypresses=int, interval_ms=int,
    ),
    ("scroll_probe", "skipped"): dict(**MEASUREMENT, status=str, reason=str),
}
DISTRIBUTION = dict(runs=int, p50_ms=NUMBER, p95_ms=NUMBER, min_ms=NUMBER, max_ms=NUMBER)
TIMINGS = dict(
    sqlMs=int, buildMs=int, path=str, rowsScanned=int,
    rawRows=int, rollupRows=int, rawTurns=int, rawTurnsMeasured=bool,
    sessionPrepare=dict(aggregateUs=int, nodeSqlUs=int, pathUs=int),
)
AILOG = dict(
    db_path=SCALAR_PATH, query_only=int,
    scenarios=[dict(name=str, reports=[dict(name=str, timings=TIMINGS)])],
    repeated=[dict(
        name=str, cold=DISTRIBUTION, warm=DISTRIBUTION, sample_rows=int, sample_json_bytes=int,
        sample_json_bytes_min=int, sample_json_bytes_max=int, note=str,
    )],
)
ENVELOPE = dict(schema_version=int, generated_at=str, repo_root=SCALAR_PATH, notes=[str])
NORMAL = dict(
    **ENVELOPE, app=APP, data_json_candidates=[DATA], target_process=SNAPSHOT,
)
NORMAL["measurements"] = [MEASUREMENT_SCHEMAS]
WITH_AILOG = dict(**ENVELOPE, ailog=AILOG)
# Older published baselines use these already-synthetic paths; their measurements stay intact.
EXAMPLE_PATH = re.compile(r"C:/Examples/(?:sample-repo|profile|apps)(?:/[^/\\]+)*")
REPORT_PATH = re.compile(r"<(?:repo|home|appdata|localappdata|external)>(?:/[^/\\:]+)*")
ABSOLUTE_PATH = re.compile(
    r"(?i)[a-z]:[/\\]|\\\\|(?:^|[\s'\x22(])[/\\](?![/\s\\])[\w.]"
    r"|(?<![\w:/>])/(?:[\w.-]+/)+"
    r"|(?<=\d:)/[^\s/\\'\x22<>|:;,)]"
    r"|[?]\\UNC\\|(?<!\w)file://"
)
OPTIONAL = {
    id(AILOG): {"repeated"},
    id(TIMINGS): {"rawRows", "rollupRows", "rawTurns", "rawTurnsMeasured", "sessionPrepare"},
}



def require(condition, message):
    if not condition:
        raise ValueError(message)


def validate(value, schema, location, *, historical):
    if schema in (SCALAR_PATH, OPTIONAL_PATH):
        if value is None and schema is OPTIONAL_PATH:
            return
        require(type(value) is str and (
            REPORT_PATH.fullmatch(value) or historical and EXAMPLE_PATH.fullmatch(value)
        ), f"{location}: expected a portable path")
    elif schema is EXECUTABLE_HASH:
        require(value is None or (type(value) is str and re.fullmatch(r"[0-9a-fA-F]{64}", value)), location)
    elif schema is MEASUREMENT_SCHEMAS:
        require(type(value) is dict, location)
        variant = (value.get("kind"), value.get("status"))
        require(variant in MEASUREMENT_SCHEMAS, f"{location}: unknown measurement variant")
        validate(value, MEASUREMENT_SCHEMAS[variant], location, historical=historical)
    elif isinstance(schema, dict):
        require(type(value) is dict, location)
        require(value.keys() <= schema.keys(), f"{location}: unexpected keys")
        require(schema.keys() - OPTIONAL.get(id(schema), set()) <= value.keys(), f"{location}: missing keys")
        for key, child in value.items():
            validate(child, schema[key], f"{location}.{key}", historical=historical)
    elif isinstance(schema, list):
        require(type(value) is list, location)
        for index, child in enumerate(value):
            validate(child, schema[0], f"{location}[{index}]", historical=historical)
    else:
        require(type(value) in (schema if isinstance(schema, tuple) else (schema,)), location)
        if isinstance(value, str):
            require(not ABSOLUTE_PATH.search(value), f"{location}: absolute path in text")


def validate_report(report, location, *, historical=True):
    require(type(report) is dict, f"{location}: expected an object")
    validate(report, WITH_AILOG if "ailog" in report else NORMAL, location, historical=historical)


if __name__ == "__main__":
    try:
        value = json.loads(base64.b64decode(sys.stdin.buffer.read().strip(), validate=True))
        validate_report(value, "generated report", historical=False)
    except (TypeError, ValueError):
        raise SystemExit(1)
