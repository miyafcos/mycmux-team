"""Read and validate the portable fields of a native Claude launch record."""
from __future__ import annotations

import json
import re
import uuid
from pathlib import Path

VALUE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._/-]{0,127}")


def _model_fields(obj: dict, singular: str, plural: str) -> dict:
    if singular in obj and plural in obj:
        raise ValueError(f"Conflicting launch fields {singular} and {plural}")
    field = plural if plural in obj else singular
    value = obj.get(field)
    if field == singular and (value is None or value == ""):
        return {}
    if (field == plural and not isinstance(value, list)) or (field == singular and not isinstance(value, str)):
        raise ValueError(f"Invalid launch field {field}")
    models = value if field == plural else [value]
    if not all(isinstance(m, str) and VALUE.fullmatch(m) for m in models):
        raise ValueError(f"Invalid launch field {field}")
    return {plural: models} if models else {}


def portable_profile(value: object) -> dict | None:
    if not isinstance(value, dict) or value.keys() - {"subagent_models", "subagent_model", "collab"}:
        raise ValueError("Unknown or invalid Claude launch profile fields")
    result = _model_fields(value, "subagent_model", "subagent_models")
    tools = value.get("collab", {})
    if not isinstance(tools, dict) or tools.keys() - {"codex", "agy", "grok"}:
        raise ValueError("Unknown or invalid collaboration tool")
    if tools:
        result["collab"] = {}
    for tool, choice in tools.items():
        if not isinstance(choice, dict) or choice.keys() - {"models", "model", "effort"}:
            raise ValueError(f"Unknown or invalid {tool} profile fields")
        selected = _model_fields(choice, "model", "models")
        effort = choice.get("effort")
        if effort is not None:
            if not isinstance(effort, str) or not VALUE.fullmatch(effort):
                raise ValueError(f"Invalid {tool} effort")
            selected["effort"] = effort
        result["collab"][tool] = selected
    return result or None


def session_profile(runtime: Path, session: str) -> dict | None:
    try:
        canonical = str(uuid.UUID(session)) if len(session) == 36 else None
    except ValueError:
        return None
    if canonical is None:
        return None
    root = runtime / "claude-launch"
    try:
        raw = (root / "sessions" / canonical).read_text(encoding="utf-8")
    except FileNotFoundError:
        if (root / "required" / canonical).exists():
            raise ValueError(f"Required Claude launch record is missing for {canonical}")
        return None
    try:
        profile = portable_profile(json.loads(raw))
        if profile is None:
            raise ValueError("Empty profile in a recorded conversation")
        return profile
    except ValueError as error:
        raise ValueError(f"Invalid Claude launch record {canonical}: {error}") from error
