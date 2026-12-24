"""Best-effort lifecycle hook bridge for mycmux-managed agent hooks."""

from __future__ import annotations

import hashlib
import json
import os
import socket
import sys
import time
from pathlib import Path
from typing import Any


DEADLINE_SECONDS = 0.5
MAX_INPUT_BYTES = 1024 * 1024
MAX_REPLY_BYTES = 64 * 1024
NON_BLOCKING_NOTIFICATION_TYPES = (
    "idle_prompt",
    "auth_success",
    "elicitation_complete",
    "elicitation_response",
    "agent_completed",
    "quota_auto_resume_fired",
    "quota_auto_resume_stale",
    "quota_auto_resume_disabled",
    # Grok announces finished work as a notification; nothing waits for an answer.
    "task_complete",
    "turn_complete",
)

# Grok also runs Stop while it closes a conversation. That is not a finished reply.
GROK_CLOSING_STOP_REASONS = ("channel_closed", "shutdown")

RESUMING_PRE_TOOL_NAMES = (
    "Bash", "PowerShell", "Edit", "Write", "MultiEdit", "NotebookEdit",
    "WebFetch", "WebSearch", "Agent", "Skill",
)


def _argument(name: str) -> str | None:
    try:
        index = sys.argv.index(name)
        return sys.argv[index + 1]
    except (ValueError, IndexError):
        return None


def _runtime_dir() -> Path:
    configured = os.environ.get("MYCMUX_RUNTIME_DIR")
    if configured:
        return Path(configured)
    home = os.environ.get("USERPROFILE") or os.environ.get("HOME")
    return Path(home or ".") / ".mycmux"


def _first_text(payload: dict[str, Any], *keys: str) -> str | None:
    for key in keys:
        value = payload.get(key)
        if isinstance(value, str) and value.strip():
            return value
    return None


def _identity(payload: dict[str, Any], provider: str, event_kind: str) -> dict[str, Any] | None:
    provider_session_id = _first_text(
        payload,
        "session_id",
        "sessionId",
        "thread_id",
        "threadId",
        "conversation_id",
        "conversationId",
    )
    if provider_session_id is None:
        return None
    # Sending the same prompt twice can give the same input, and this helper
    # never sends an event twice. So each run is an event of its own.
    canonical = json.dumps(
        {"provider": provider, "event_kind": event_kind, "payload": payload, "run": [time.time_ns(), os.getpid()]},
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
    ).encode("utf-8")
    digest = hashlib.sha256(canonical).hexdigest()
    provider_turn_id = _first_text(
        payload,
        "turn_id",
        "turnId",
        "provider_turn_id",
        "tool_use_id",
        "toolUseId",
    ) or f"hook:{digest}"
    source_event_id = _first_text(
        payload,
        "source_event_id",
        "event_id",
        "eventId",
        "hook_event_id",
        "hookEventId",
    ) or f"hook:{digest}"
    body = {
        "event_kind": event_kind,
        "provider_session_id": provider_session_id,
        "provider_turn_id": provider_turn_id,
        "source_event_id": source_event_id,
        "provider": provider,
    }
    # Use the helper's actual PID, never a value supplied by hook stdin.
    body["sender_pid"] = os.getpid()
    # Main-thread hooks have no agent_id. Preserve valid child identity as
    # metadata without changing the existing turn or event identity.
    agent_id = payload.get("agent_id")
    if (
        isinstance(agent_id, str)
        and 0 < len(agent_id) <= 128
        and agent_id.isascii()
        and all(char.isalnum() or char in "-_" for char in agent_id)
    ):
        body["agent_id"] = agent_id
    return body


def _exchange(stream: socket.socket, request: dict[str, Any], deadline: float) -> dict[str, Any] | None:
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        return None
    stream.settimeout(remaining)
    stream.sendall(json.dumps(request, separators=(",", ":")).encode("utf-8") + b"\n")
    reply = bytearray()
    while b"\n" not in reply and len(reply) <= MAX_REPLY_BYTES:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return None
        stream.settimeout(remaining)
        chunk = stream.recv(4096)
        if not chunk:
            return None
        reply.extend(chunk)
    if len(reply) > MAX_REPLY_BYTES:
        return None
    parsed = json.loads(bytes(reply).split(b"\n", 1)[0])
    return parsed if isinstance(parsed, dict) else None


def _is_cursor_hook_payload(payload: dict[str, Any]) -> bool:
    """Inherited Cursor env alone must never suppress a nested Claude Code."""
    return bool(os.environ.get("CURSOR_VERSION")) and (
        isinstance(payload.get("cursor_version"), str)
        and bool(payload["cursor_version"])
        and isinstance(payload.get("workspace_roots"), list)
        and isinstance(payload.get("hook_event_name"), str)
        and payload["hook_event_name"] in {
            "sessionStart", "sessionEnd", "preToolUse", "postToolUse",
            "postToolUseFailure", "subagentStart", "subagentStop",
            "beforeShellExecution", "afterShellExecution", "beforeMCPExecution",
            "afterMCPExecution", "beforeReadFile", "afterFileEdit",
            "beforeSubmitPrompt", "preCompact", "stop",
            "afterAgentResponse", "afterAgentThought",
        }
    )


def _run() -> None:
    deadline = time.monotonic() + DEADLINE_SECONDS
    hook_cap = os.environ.get("MYCMUX_HOOK_CAP")
    if not hook_cap:
        return
    provider = _argument("--provider")
    event_kind = _argument("--event-kind")
    if provider not in {"claude", "codex", "grok"} or event_kind not in {
        "turn_active",
        "post_tool_use",
        "session_start",
        "pre_tool_use",
        "attention_required",
        "turn_ended",
        "process_exited",
        "session_terminated",
        "failed",
        "cancelled",
        "rate_limited",
    }:
        return
    raw = sys.stdin.buffer.read(MAX_INPUT_BYTES + 1)
    if len(raw) > MAX_INPUT_BYTES:
        return
    payload = json.loads(raw)
    if not isinstance(payload, dict):
        return
    if provider == "claude" and _is_cursor_hook_payload(payload):
        return
    notification_type = payload.get("notification_type") or payload.get("notificationType")
    subagent = False
    prompt_id = None
    own_request_only = False
    if provider == "grok":
        # A subagent runs hooks under its own conversation id. Only its own
        # permission prompt concerns the pane, and it must not rebind the tab.
        subagent = _first_text(payload, "subagentType", "subagent_type") is not None
        if subagent and not (
            event_kind in ("post_tool_use", "cancelled")
            or (event_kind == "attention_required" and notification_type == "permission_prompt")
        ):
            return
        if event_kind == "turn_ended" and payload.get("reason") in GROK_CLOSING_STOP_REASONS:
            return
        # A tool result names the turn it ran in, not the latest one started.
        if not subagent and event_kind in ("turn_active", "cancelled"):
            prompt_id = _first_text(payload, "promptId", "prompt_id")
    # A tool result, or a subagent's declined prompt, ends only what its own
    # sender asked: another agent's request can still be on screen.
    if event_kind == "post_tool_use" or (subagent and event_kind == "cancelled"):
        own_request_only = True
        event_kind = "turn_active"
    if event_kind == "pre_tool_use":
        tool_name = payload.get("tool_name")
        if tool_name == "AskUserQuestion":
            event_kind = "attention_required"
        elif tool_name in RESUMING_PRE_TOOL_NAMES:
            event_kind = "turn_active"
        else:
            return
    elif event_kind == "attention_required" and notification_type in NON_BLOCKING_NOTIFICATION_TYPES:
        return
    body = _identity(payload, provider, event_kind)
    if body is None:
        return
    # A permission prompt is on screen while it waits, so the screen can tell
    # when it was answered. A question may not be, and is left to its own hook.
    if (
        event_kind == "attention_required"
        and payload.get("tool_name") != "AskUserQuestion"
        and (
            payload.get("hook_event_name") == "PermissionRequest"
            or notification_type == "permission_prompt"
        )
    ):
        body["permission"] = True
    if subagent:
        # Not every event is sure to name the subagent. Its conversation id
        # already tells subagents apart, so they all share one agent id.
        body["agent_id"] = "grok-subagent"
    if own_request_only:
        body["own_request_only"] = True
    if prompt_id is not None:
        body["prompt_id"] = prompt_id
    if event_kind == "session_start":
        source = payload.get("source")
        if provider != "claude" or source not in ("startup", "resume", "clear", "compact", "fork"):
            return
        body["source"] = source
    port_text = (_runtime_dir() / "mycmux.port").read_text(encoding="utf-8").strip()
    port = int(port_text)
    if not 1 <= port <= 65535:
        return
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        return
    with socket.create_connection(("127.0.0.1", port), timeout=remaining) as stream:
        health = _exchange(
            stream,
            {"id": 1, "hook_cap": hook_cap, "cmd": "hook.health", "body": {}},
            deadline,
        )
        if not health or not health.get("ok"):
            return
        result = health.get("result")
        if not isinstance(result, dict) or result.get("protocol_major") != 1:
            return
        _exchange(
            stream,
            {"id": 2, "hook_cap": hook_cap, "cmd": "hook.observe", "body": body},
            deadline,
        )


def main() -> int:
    try:
        _run()
    except BaseException:
        pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
