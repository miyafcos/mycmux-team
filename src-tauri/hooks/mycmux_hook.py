"""Best-effort lifecycle hook bridge for mycmux-managed agent hooks."""

from __future__ import annotations

import hashlib
import hmac
import json
import os
import socket
import sys
import time
from pathlib import Path
from typing import Any


DEADLINE_SECONDS = 0.5
# A question, an approval and the end of a reply are worth waiting for: each of
# two tries gets this long when the first does not arrive. The CLI stops a hook
# after 5 s, Python's start included.
RETRIED_DEADLINE_SECONDS = 1.5
# A refusal comes back at once: the app gets this long before the second try.
RETRY_GAP_SECONDS = 0.4
RETRIED_EVENT_KINDS = ("attention_required", "turn_ended", "failed", "cancelled", "rate_limited")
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
# The only notifications that mean an answer is awaited. Any other kind is just
# a reason for the app to look at the conversation again.
ASKING_NOTIFICATION_TYPES = ("permission_prompt", "elicitation_dialog", "elicitation_url_dialog")
HOOK_NAMES = (
    "SessionStart", "UserPromptSubmit", "PreToolUse", "PermissionRequest", "Notification",
    "PostToolUse", "PostToolUseFailure", "Stop", "StopFailure", "StopCancelled", "SessionEnd",
)

# Background work with one of these is over. Any other status, `pending` among
# them, is work the conversation still waits for.
ENDED_TASK_STATUSES = ("completed", "failed", "killed", "stopped")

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


def _label(value: Any, limit: int = 64) -> str | None:
    """A short name or id. Anything that could carry free text is refused."""
    if (
        isinstance(value, str)
        and 0 < len(value) <= limit
        and value.isascii()
        and all(char.isalnum() or char in "-_.: " for char in value)
    ):
        return value
    return None


def _cron_field(text: str, low: int, high: int) -> set[int] | None:
    values: set[int] = set()
    for part in text.split(","):
        span, _, step = part.partition("/")
        first, _, last = span.partition("-")
        try:
            start = low if span == "*" else int(first)
            end = high if span == "*" else int(last) if last else high if step else start
            stride = int(step) if step else 1
        except ValueError:
            return None
        if stride < 1 or not low <= start <= end <= high:
            return None
        values.update(range(start, end + 1, stride))
    return values


def _next_run(cron: dict[str, Any], now: Any = None) -> int | None:
    """When a scheduled prompt runs next, in Unix ms."""
    # Only the end of a reply needs it.
    from datetime import datetime, timedelta

    text = cron.get("schedule") or cron.get("cron")
    fields = text.split() if isinstance(text, str) else []
    if len(fields) != 5:
        return None
    bounds = ((0, 59), (0, 23), (1, 31), (1, 12), (0, 7))
    parsed = [_cron_field(field, low, high) for field, (low, high) in zip(fields, bounds)]
    if any(values is None for values in parsed):
        return None
    minutes, hours, days, months, weekdays = parsed
    weekdays = {day % 7 for day in weekdays}
    # As cron does it: with a day and a weekday both given, either will do.
    either = not fields[2].startswith("*") and not fields[4].startswith("*")
    now = now or datetime.now()
    # A one-time prompt for a date whose minute went by during a long reply runs
    # when the reply ends: it is due at that passed time, not a year from now.
    once = cron.get("recurring") is False and fields[2] != "*" and fields[3] != "*"
    after = now - timedelta(days=1) if once else now
    for ahead in range(367):
        day = after + timedelta(days=ahead)
        if day.month not in months:
            continue
        on_day, on_weekday = day.day in days, day.isoweekday() % 7 in weekdays
        if not (on_day or on_weekday if either else on_day and on_weekday):
            continue
        for hour in sorted(hours):
            for minute in sorted(minutes):
                at = day.replace(hour=hour, minute=minute, second=0, microsecond=0)
                if at > after:
                    return int(at.timestamp() * 1000)
    return None


def _tool_key(hook_cap: str, payload: dict[str, Any]) -> str | None:
    """Ties an approval to its tool call: the approval hook has no tool id."""
    name = payload.get("tool_name")
    if not isinstance(name, str) or "tool_input" not in payload:
        return None
    text = name + "\n" + json.dumps(payload["tool_input"], ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hmac.new(hook_cap.encode("utf-8"), text.encode("utf-8", "surrogatepass"), hashlib.sha256).hexdigest()[:16]


def _details(payload: dict[str, Any], event_kind: str) -> dict[str, Any]:
    """Names, counts and times the app may keep. Never a prompt, command or reply."""
    details: dict[str, Any] = {}
    if payload.get("hook_event_name") in HOOK_NAMES:
        details["hook"] = payload["hook_event_name"]
    for key in ("tool_name", "tool_use_id"):
        value = _label(payload.get(key), 128)
        if value is not None:
            details[key] = value
    if event_kind == "session_terminated":
        reason = _label(payload.get("reason"))
        if reason is not None:
            details["reason"] = reason
    if event_kind == "turn_ended":
        # A missing list stays missing: the app must not read it as "nothing left".
        tasks = payload.get("background_tasks")
        if isinstance(tasks, list):
            details["background_tasks"] = [
                {"type": _label(task.get("type")) or "other", "running": task.get("status") not in ENDED_TASK_STATUSES}
                for task in tasks if isinstance(task, dict)
            ]
        crons = payload.get("session_crons")
        if isinstance(crons, list):
            runs = [(_label(cron.get("id"), 128) or "", run) for cron in crons
                    if isinstance(cron, dict) and (run := _next_run(cron))]
            # None says nothing is scheduled; a schedule that cannot be read says nothing.
            if runs or not crons:
                details["cron_runs"] = runs
                details["resume_at"] = min((run for _, run in runs), default=None)
    return details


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


def _deliver(port: int, hook_cap: str, body: dict[str, Any], deadline: float) -> bool:
    """False when another try could still get the event through."""
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        return False
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=remaining) as stream:
            reply = _exchange(
                stream,
                {"id": 1, "hook_cap": hook_cap, "cmd": "hook.observe", "body": body},
                deadline,
            )
    except (OSError, ValueError):
        return False
    return reply is not None and (bool(reply.get("ok")) or reply.get("retryable") is not True)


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
    started = time.monotonic()
    fired_at = int(time.time() * 1000)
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
    wire_kind = event_kind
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
    elif event_kind == "attention_required":
        if notification_type in NON_BLOCKING_NOTIFICATION_TYPES:
            return
        # Codex only reports approvals here; the others also send notifications.
        if (
            provider != "codex"
            and payload.get("hook_event_name") != "PermissionRequest"
            and notification_type not in ASKING_NOTIFICATION_TYPES
        ):
            event_kind = "notice"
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
    body["fired_at"] = fired_at
    body.update(_details(payload, event_kind))
    if wire_kind == "pre_tool_use" or payload.get("hook_event_name") == "PermissionRequest":
        tool_key = _tool_key(hook_cap, payload)
        if tool_key is not None:
            body["tool_key"] = tool_key
    if notification_type is not None:
        body["notification_type"] = _label(notification_type) or "other"
    port_text = (_runtime_dir() / "mycmux.port").read_text(encoding="utf-8").strip()
    port = int(port_text)
    if not 1 <= port <= 65535:
        return
    retried = event_kind in RETRIED_EVENT_KINDS
    wait = RETRIED_DEADLINE_SECONDS if retried else DEADLINE_SECONDS
    # The second try sends the same body, so the app can tell it is the same event.
    if not _deliver(port, hook_cap, body, started + wait) and retried:
        time.sleep(max(0.0, min(RETRY_GAP_SECONDS, started + wait - time.monotonic())))
        _deliver(port, hook_cap, body, min(time.monotonic() + wait, started + 2 * wait))


def main() -> int:
    try:
        _run()
    except BaseException:
        pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
