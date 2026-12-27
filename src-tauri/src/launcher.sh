#!/bin/bash
# Terminal launcher - arrow keys, j/k, or number keys
# Called from .bashrc

# Unexport the one-shot line before even platform detection can spawn a child.
unset __MYCMUX_TERMINAL_COMMAND
__MYCMUX_TERMINAL_COMMAND="${MYCMUX_LAUNCH_COMMAND-}"
unset MYCMUX_LAUNCH_COMMAND

# Rust owns profile generation and the child environment. Keep the one-shot
# inputs local so preflight, tracking, and later shell commands cannot inherit them.
unset __MYCMUX_PROFILE __MYCMUX_PROFILE_RECORD __MYCMUX_CLAUDE_FRESH __MYCMUX_PROFILE_ENV __MYCMUX_PROFILE_COMMITTED
__MYCMUX_PROFILE="${MYCMUX_LAUNCH_PROFILE:-}"
__MYCMUX_PROFILE_RECORD="${MYCMUX_LAUNCH_PROFILE_RECORD:-}"
__MYCMUX_CLAUDE_FRESH="${MYCMUX_LAUNCH_CLAUDE_FRESH:-}"
__MYCMUX_PROFILE_ENV=()
unset MYCMUX_LAUNCH_PROFILE MYCMUX_LAUNCH_PROFILE_RECORD MYCMUX_LAUNCH_CLAUDE_FRESH
for __profile_key in CODEX_COLLAB AGY_COLLAB GROK_COLLAB MYCMUX_COLLAB MYCMUX_SUBAGENT_MODELS \
  MYCMUX_COLLAB_CODEX_MODELS MYCMUX_COLLAB_CODEX_EFFORT \
  MYCMUX_COLLAB_AGY_MODELS MYCMUX_COLLAB_AGY_EFFORT \
  MYCMUX_COLLAB_GROK_MODELS MYCMUX_COLLAB_GROK_EFFORT; do
  if [ -n "$__MYCMUX_PROFILE" ] && [ -n "${!__profile_key-}" ]; then
    __MYCMUX_PROFILE_ENV+=("$__profile_key=${!__profile_key}")
  fi
  unset "$__profile_key"
done
unset __profile_key
# Retired one-shot inputs must not reach a newly launched tool.
unset MYCMUX_LAUNCH_SUBAGENT_MODEL MYCMUX_LAUNCH_COLLAB_CODEX_MODEL MYCMUX_LAUNCH_COLLAB_AGY_MODEL \
  MYCMUX_LAUNCH_PROFILE_SUBAGENT_MODEL MYCMUX_COLLAB_CODEX_MODEL MYCMUX_COLLAB_AGY_MODEL

__mycmux_terminal_shell() {
  local __mycmux_terminal_line="$__MYCMUX_TERMINAL_COMMAND"
  unset __MYCMUX_TERMINAL_COMMAND MYCMUX_LAUNCH_TARGET
  [ -n "$__mycmux_terminal_line" ] || return 0
  if ! __mycmux_terminal_line_valid "$__mycmux_terminal_line"; then
    printf '%s\n' 'Terminal command must be one line of at most 4096 characters.' >&2
    return 0
  fi
  # The line is already shell source. Never interpolate it into another command.
  eval -- "$__mycmux_terminal_line"
  return 0
}

__mycmux_terminal_line_valid() {
  local __mycmux_terminal_line="$1"
  # Count UTF-16 units from UTF-8 bytes without relying on installed locales
  # or bash-4 Unicode escapes (macOS still ships bash 3.2).
  local LC_ALL=C
  local __mycmux_leads="${__mycmux_terminal_line//[$'\200'-$'\277']/}"
  local __mycmux_astral="${__mycmux_terminal_line//[!$'\360'-$'\364']/}"
  if [ "$(( ${#__mycmux_leads} + ${#__mycmux_astral} ))" -gt 4096 ] ||
      [[ "$__mycmux_terminal_line" == *[$'\001'-$'\037'$'\177']* ]] ||
      [[ "$__mycmux_terminal_line" == *$'\302'[$'\200'-$'\237']* ]] ||
      [[ "$__mycmux_terminal_line" == *$'\342\200\250'* || "$__mycmux_terminal_line" == *$'\342\200\251'* ]] ||
      [[ "$__mycmux_terminal_line" != *[![:space:]]* ]]; then
    return 1
  fi
  return 0
}

__MYCMUX_UNAME="$(uname -s 2>/dev/null || echo "")"
case "${MSYSTEM:-}:$__MYCMUX_UNAME" in
  *MINGW*|*MSYS*|*CYGWIN*) __MYCMUX_PLATFORM=windows ;;
  *:Darwin) __MYCMUX_PLATFORM=macos ;;
  *:Linux) __MYCMUX_PLATFORM=linux ;;
  *) __MYCMUX_PLATFORM=other ;;
esac
__MYCMUX_OMP_COMMAND="omp"
unset __MYCMUX_PENDING_LAUNCH_KIND
if [ "$__MYCMUX_PLATFORM" = windows ]; then
  __MYCMUX_OMP_COMMAND="$HOME/AppData/Local/omp/omp.exe"
fi

__mycmux_is_windows_shell() {
  [ "$__MYCMUX_PLATFORM" = "windows" ]
}

# BEGIN CODEX RESTORE HOOKS
__mycmux_python() {
  local candidate
  if __mycmux_is_windows_shell; then
    for candidate in python python3; do
      command -v "$candidate" >/dev/null 2>&1 && { command -v "$candidate"; return 0; }
    done
  else
    for candidate in python3 python; do
      command -v "$candidate" >/dev/null 2>&1 && { command -v "$candidate"; return 0; }
    done
  fi
  return 1
}
# END CODEX RESTORE HOOKS

__mycmux_lower_ascii_into() {
  local value="$1"
  value="${value//A/a}"
  value="${value//B/b}"
  value="${value//C/c}"
  value="${value//D/d}"
  value="${value//E/e}"
  value="${value//F/f}"
  value="${value//G/g}"
  value="${value//H/h}"
  value="${value//I/i}"
  value="${value//J/j}"
  value="${value//K/k}"
  value="${value//L/l}"
  value="${value//M/m}"
  value="${value//N/n}"
  value="${value//O/o}"
  value="${value//P/p}"
  value="${value//Q/q}"
  value="${value//R/r}"
  value="${value//S/s}"
  value="${value//T/t}"
  value="${value//U/u}"
  value="${value//V/v}"
  value="${value//W/w}"
  value="${value//X/x}"
  value="${value//Y/y}"
  value="${value//Z/z}"
  __MYCMUX_LOWER_RESULT="$value"
}

__mycmux_read_key_with_timeout() {
  local __mycmux_out_var="$1"
  local __mycmux_timeout="$2"
  local __mycmux_key
  local __mycmux_status
  if [ "${BASH_VERSINFO[0]:-0}" -ge 4 ]; then
    IFS= read -rsn1 -t "$__mycmux_timeout" -u "$__CMUX_MENU_FD" __mycmux_key
  else
    IFS= read -rsn1 -t 1 -u "$__CMUX_MENU_FD" __mycmux_key
  fi
  __mycmux_status=$?
  printf -v "$__mycmux_out_var" '%s' "$__mycmux_key"
  return "$__mycmux_status"
}

# MSYS bash severs the Windows process ancestry when it runs a shebang-script
# wrapper as an external command (the fork copy that execs the interpreter
# dies), so agents launched via ~/bin/claude etc. are orphaned from the pane
# shell and invisible to the Rust monitor's descendant scan (agent badge,
# savepoint button, mapping retention). Direct .cmd/.exe children keep an
# intact chain, so route the agent commands to their .cmd shims and export
# the functions for the interactive shell that replaces the launcher.
# BEGIN CODEX RESTORE HOOKS
__mycmux_clear_conversation_env() {
  unset CODEX_COLLAB AGY_COLLAB GROK_COLLAB MYCMUX_COLLAB MYCMUX_SUBAGENT_MODELS \
    MYCMUX_LAUNCH_PROFILE MYCMUX_LAUNCH_PROFILE_RECORD MYCMUX_LAUNCH_CLAUDE_FRESH \
    MYCMUX_COLLAB_CODEX_MODELS MYCMUX_COLLAB_CODEX_EFFORT MYCMUX_COLLAB_AGY_MODELS \
    MYCMUX_COLLAB_AGY_EFFORT MYCMUX_COLLAB_GROK_MODELS MYCMUX_COLLAB_GROK_EFFORT
}

__mycmux_issue_hook_cap() (
  __mycmux_clear_conversation_env
  local provider="$1" python code reason tab
  [ -n "${MYCMUX_PANE_SESSION_ID:-}" ] || return 1
  code=1
  if python="$(__mycmux_python)"; then
    MYCMUX_HOOK_PROVIDER="$provider" MYCMUX_GROK_PICKER="${2:-}" "$python" - <<'PY' 2>/dev/null && return 0
import json
import os
import socket
import time
from pathlib import Path

runtime = Path(os.environ.get("MYCMUX_RUNTIME_DIR") or (Path.home() / ".mycmux"))
started = time.monotonic()
end = started + 1.9

def remaining(deadline):
    delay = deadline - time.monotonic()
    if delay <= 0:
        raise TimeoutError
    return delay

def read_result(client, deadline):
    raw = bytearray()
    while b"\n" not in raw:
        client.settimeout(remaining(deadline))
        chunk = client.recv(4096)
        if not chunk or len(raw) + len(chunk) > 8192:
            raise ValueError
        raw.extend(chunk)
    response = json.loads(raw.split(b"\n", 1)[0])
    if not isinstance(response, dict) or response.get("error"):
        raise RuntimeError
    result = response.get("result")
    if not isinstance(result, dict):
        raise ValueError
    return result

for attempt in range(2):
    # The port file or terminal may not yet be ready at startup.
    wait = started + 0.3 - time.monotonic()
    if attempt and wait > 0:
        time.sleep(wait)
    deadline = min(end, time.monotonic() + 0.9)
    try:
        port = int((runtime / "mycmux.port").read_text(encoding="utf-8").strip())
        request = {
            "token": (runtime / "mycmux.token").read_text(encoding="utf-8").strip(),
            "cmd": "launch.issue_hook_cap",
            "confirm_delivery": True,
            "args": {
                "terminal_session_id": os.environ["MYCMUX_PANE_SESSION_ID"],
                "provider": os.environ["MYCMUX_HOOK_PROVIDER"],
            },
        }
        if os.environ.get("MYCMUX_GROK_PICKER") == "1":
            request["args"]["grok_picker"] = True
        with socket.create_connection(("127.0.0.1", port), timeout=remaining(deadline)) as client:
            client.settimeout(remaining(deadline))
            client.sendall(json.dumps(request, separators=(",", ":")).encode("utf-8") + b"\n")
            result = read_result(client, deadline)
            capability = result.get("hook_cap")
            if not isinstance(capability, str) or not capability.strip() or len(capability) > 512:
                raise ValueError
            if result.get("confirm_delivery") is True:
                client.settimeout(remaining(deadline))
                client.sendall(b"received\n")
                if read_result(client, deadline).get("ready") is not True:
                    raise ValueError
            remaining(deadline)
            print(capability, end="")
            raise SystemExit(0)
    except (TimeoutError, socket.timeout):
        code = 2
    except OSError:
        code = 3
    except RuntimeError:
        code = 4
    except (ValueError, KeyError, OverflowError):
        code = 5
raise SystemExit(code)
PY
    code=$?
  fi
  case "$code" in
    2) reason=timeout ;;
    3) reason=unavailable ;;
    4) reason=rejected ;;
    5) reason=invalid ;;
    *) reason=helper ;;
  esac
  # The socket itself may be down. Only the app writes the diagnostic.
  if [ -n "${MYCMUX_RUNTIME_DIR:-}" ]; then
    tab="${MYCMUX_TAB_ID:-${MYCMUX_PANE_SESSION_ID: -36}}"
    [[ "$tab" =~ ^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$ ]] || tab=unknown
    local dir="$MYCMUX_RUNTIME_DIR/hook-failures"
    ( set -C; mkdir -p "$dir" && : > "$dir/$tab.$reason.$$-$RANDOM-$RANDOM" ) 2>/dev/null
  fi
  return 1
)

__mycmux_ensure_dispatch_guard() (
  # Keep the session-dispatch guard (dispatch_guard.py, shipped in the Claude skill
  # pack) alive whenever an agent TUI starts. `ensure` is idempotent and runs
  # detached, so a missing or broken guard never delays or breaks the launch.
  # MYCMUX_DISPATCH_GUARD=off opts out. Mirrors Start-MycmuxDispatchGuard in launcher.ps1.
  [ "${MYCMUX_DISPATCH_GUARD:-}" = "off" ] && return 0
  __mycmux_clear_conversation_env
  local guard="$HOME/.claude/skills/session-dispatch/scripts/dispatch_guard.py"
  [ -f "$guard" ] || return 0
  local python=""
  python="$(__mycmux_python)" || return 0
  ( "$python" -X utf8 "$guard" ensure >/dev/null 2>&1 & ) >/dev/null 2>&1
  return 0
)

__mycmux_with_hook_cap() {
  local provider="$1"
  shift
  local launch_kind="${__MYCMUX_PENDING_LAUNCH_KIND:-}"
  unset __MYCMUX_PENDING_LAUNCH_KIND
  local capability="" picker=""
  if [ "$provider" = grok ] && [ "$launch_kind" = grok-picker ]; then
    launch_kind=resume
    picker=1
  fi
  # Issuing another grant for this pane would invalidate the parent CLI's hooks.
  if [ -z "${MYCMUX_HOOK_CAP:-}" ]; then
    capability="$(__mycmux_issue_hook_cap "$provider" "$picker")" || capability=""
  fi
  # MSYS env can orphan a Windows shim when its exec/fork parent exits.
  # A Bash subshell scopes the capability without breaking PTY ancestry or
  # changing the calling shell's environment.
  (
    unset MYCMUX_HOOK_CAP MYCMUX_LAUNCH_KIND
    __mycmux_ensure_dispatch_guard
    [ -z "$capability" ] || export MYCMUX_HOOK_CAP="$capability"
    [ -z "$launch_kind" ] || export MYCMUX_LAUNCH_KIND="$launch_kind"
    if [ "$provider" = claude ]; then
      local entry
      for entry in "${claude_process_env[@]}"; do export "$entry"; done
    fi
    "$@"
  )
}
# END CODEX RESTORE HOOKS

__mycmux_codex_with_pane() {
  local executable="$1"
  shift
  local home_args=()
  if [ "${MYCMUX_ACCOUNT_HOME_KIND:-}" = "codex" ]; then
    home_args=(--no-daemon -c 'cli_auth_credentials_store="file"')
  fi
  if [ -n "${MYCMUX_PANE_SESSION_ID:-}" ]; then
    local pane_value="${MYCMUX_PANE_SESSION_ID//\\/\\\\}"
    pane_value="${pane_value//\"/\\\"}"
    home_args+=(-c "shell_environment_policy.set.MYCMUX_PANE_SESSION_ID=\"$pane_value\"")
  fi
  if [ -n "${MYCMUX_TAB_ID:-}" ]; then
    home_args+=(-c "shell_environment_policy.set.MYCMUX_TAB_ID=\"$MYCMUX_TAB_ID\"")
  fi
  __mycmux_with_hook_cap codex "$executable" "${home_args[@]}" -c check_for_update_on_startup=false "$@"
}

__mycmux_claude_codex_launch_args() {
  __MYCMUX_CLAUDE_CODEX_ARGS=("$@")
  __mycmux_claude_codex_registers_id "$@" || return 0
  local python session_id mapping_dir
  python="$(__mycmux_python)" || return 0
  session_id="$("$python" -I -c 'import uuid; print(uuid.uuid4())')" || return 0
  [[ "$session_id" =~ ^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$ ]] || return 0
  mapping_dir="${MYCMUX_RUNTIME_DIR:-$HOME/.mycmux}/pane-sessions"
  if ! mkdir -p "$mapping_dir" || ! printf 'claude-codex:%s\n' "$session_id" > "$mapping_dir/$MYCMUX_TAB_ID.txt"; then
    printf '%s\n' 'Claude Codex tab identity could not be registered.' >&2
    return 0
  fi
  __MYCMUX_CLAUDE_CODEX_ARGS=(--session-id "$session_id" "$@")
  # A resume has no --backend of its own, and the wrapper's default may send the
  # conversation to another provider. Remember which one it started on.
  local previous="" backend backend_dir
  for argument in "$@"; do
    backend=""
    [ "$previous" != --backend ] || backend="$argument"
    case "$argument" in --backend=*) backend="${argument#--backend=}" ;; esac
    previous="$argument"
    case "$backend" in
      gpt|claude|gemini|fugu|fcc)
        backend_dir="${MYCMUX_RUNTIME_DIR:-$HOME/.mycmux}/claude-codex-backend"
        mkdir -p "$backend_dir" && printf '%s\n' "$backend" > "$backend_dir/$session_id"
        ;;
    esac
  done
}

# True when the wrapper gives this launch its own --session-id. No log tracker
# may guess one for such a launch.
__mycmux_claude_codex_registers_id() {
  [ -n "${MYCMUX_PANE_SESSION_ID:-}" ] || return 1
  [[ "${MYCMUX_TAB_ID:-}" =~ ^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$ ]] || return 1
  local argument
  for argument in "$@"; do
    case "$argument" in
      --session-id|--session-id=*|--resume|--resume=*|--continue|--continue=*|--fork-session|--fork-session=*|--print|--print=*|--no-session-persistence|--help|--version|-p*|-r*|-c*|-h|-v|agents|attach|auth|auto-mode|doctor|gateway|import|install|logs|mcp|plugin|plugins|purge|respawn|rm|setup-token|stop|kill|ultrareview|update|upgrade) return 1 ;;
    esac
  done
  return 0
}

__mycmux_claude_codex_with_hook() {
  local executable="$1"
  shift
  __mycmux_claude_codex_launch_args "$@"
  __mycmux_with_hook_cap claude "$executable" "${__MYCMUX_CLAUDE_CODEX_ARGS[@]}"
}

__mycmux_cancel_recorded_launch() {
  local id="${__MYCMUX_RECORDED_ID:-}" root="${MYCMUX_RUNTIME_DIR:-$HOME/.mycmux}/claude-launch"
  if [[ "$id" =~ ^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$ ]]; then
    rm -f -- "$root/sessions/$id"
    if [ "${__MYCMUX_OWN_MARKER:-}" = 1 ]; then rm -f -- "$root/required/$id"; fi
    rm -f -- "$root/claims/$id"
  fi
  unset __MYCMUX_RECORDED_ID __MYCMUX_OWN_MARKER
}

__mycmux_launch_claude() {
  local executable=("$1")
  shift
  if [ "${executable[0]}" = __mycmux_run_claude_cmd ]; then
    executable+=("$1")
    shift
  fi
  local flags=() claude_process_env=() dir settings prompt
  if [[ "${__MYCMUX_PROFILE:-}" =~ ^v3-[0-9a-f]{24}$ ]]; then
    dir="${MYCMUX_RUNTIME_DIR:-$HOME/.mycmux}/claude-launch/profiles/$__MYCMUX_PROFILE"
    if [ -f "$dir/settings.json" ] && [ -f "$dir/prompt.txt" ]; then
      settings="$dir/settings.json"
      if [ "${executable[0]}" = __mycmux_run_claude_cmd ]; then
        settings="$(cygpath -aw "$settings")"
      fi
      flags=(--settings "$settings")
      prompt="$(tr -d '\r\n' < "$dir/prompt.txt")" || { __mycmux_cancel_recorded_launch; return 1; }
      [ -z "$prompt" ] || flags+=(--append-system-prompt "$prompt")
      claude_process_env=("${__MYCMUX_PROFILE_ENV[@]}")
    else
      if [ "${__MYCMUX_PROFILE_COMMITTED:-}" = 1 ]; then
        __mycmux_cancel_recorded_launch
        unset __MYCMUX_PROFILE __MYCMUX_PROFILE_RECORD __MYCMUX_PROFILE_ENV __MYCMUX_PROFILE_COMMITTED
        printf '%s\n' 'Claude launch profile is unavailable after recording; launch stopped.' >&2
        return 1
      fi
      printf '%s\n' 'Claude launch profile is unavailable; starting without it.' >&2
    fi
    unset __MYCMUX_PROFILE __MYCMUX_PROFILE_RECORD __MYCMUX_PROFILE_ENV __MYCMUX_CLAUDE_FRESH __MYCMUX_PROFILE_COMMITTED
  fi
  unset __MYCMUX_RECORDED_ID __MYCMUX_OWN_MARKER
  __mycmux_with_hook_cap claude "${executable[@]}" "${flags[@]}" "$@"
}

# Publish a completed temporary file without replacing a competing record.
__mycmux_publish_record() {
  local staged="$1" target="$2" python
  ln "$staged" "$target" 2>/dev/null && return 0
  if [ -e "$target" ]; then
    printf 'Claude conversation record already exists: %s\n' "$target" >&2
    return 1
  fi
  python="$(__mycmux_python)" || { printf 'Cannot publish %s without hard links or Python.\n' "$target" >&2; return 1; }
  "$python" - "$staged" "$target" <<'PY'
import ctypes
import os
import sys

source, target = sys.argv[1:]
try:
    if os.name == "nt":
        os.rename(source, target)
    else:
        lib = ctypes.CDLL(None, use_errno=True)
        a, b = os.fsencode(source), os.fsencode(target)
        if sys.platform == "darwin":
            rc = lib.renamex_np(a, b, 4)  # RENAME_EXCL
        else:
            rc = lib.renameat2(-100, a, -100, b, 1)  # RENAME_NOREPLACE
        if rc:
            code = ctypes.get_errno()
            raise OSError(code, os.strerror(code), target)
except (AttributeError, OSError) as error:
    print("Could not publish {}: {}".format(target, error), file=sys.stderr)
    sys.exit(1)
PY
}

__mycmux_record_claude_launch() {
  [[ "${__MYCMUX_PROFILE:-}" =~ ^v3-[0-9a-f]{24}$ ]] || return 0
  local id="$1" root="${MYCMUX_RUNTIME_DIR:-$HOME/.mycmux}/claude-launch"
  [[ "$id" =~ ^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$ ]] || return 1
  if [ ! -f "$root/profiles/$__MYCMUX_PROFILE/settings.json" ] ||
     [ ! -f "$root/profiles/$__MYCMUX_PROFILE/prompt.txt" ]; then
    unset __MYCMUX_PROFILE __MYCMUX_PROFILE_RECORD __MYCMUX_PROFILE_ENV
    # A resume fallback (in the shell or in Rust) inherits the previous conversation's profile.
    if [ "${2:-}" = resume-fallback ] || [ "${__MYCMUX_CLAUDE_FRESH:-}" = 1 ]; then
      printf '%s\n' 'Claude launch profile is unavailable; starting without it.' >&2
      return 0
    fi
    rm -- "$root/claims/$id"
    printf '%s\n' '組み合わせの設定ファイルが見つかりません。Claude Code の起動を中止しました。起動メニューで組み合わせを選び直してください。' >&2
    return 1
  fi
  local staged target="$root/sessions/$id"
  if [ -n "${__MYCMUX_PROFILE_RECORD:-}" ] && mkdir -p "$root/sessions" "$root/required" &&
     staged="$(mktemp "$root/sessions/.pending.XXXXXXXX")"; then
    if printf '%s\n' "$__MYCMUX_PROFILE_RECORD" > "$staged" && __mycmux_publish_record "$staged" "$target"; then
      __MYCMUX_RECORDED_ID="$id"
      __MYCMUX_OWN_MARKER=0
      if (set -C; : > "$root/required/$id") 2>/dev/null; then
        __MYCMUX_OWN_MARKER=1
      elif ! { [ -f "$root/required/$id" ] && : >> "$root/required/$id"; }; then
        __mycmux_cancel_recorded_launch
        rm -f -- "$staged"
        printf '%s\n' 'Could not save the Claude launch profile for the new conversation.' >&2
        return 1
      fi
      rm -f -- "$staged"
      __MYCMUX_PROFILE_COMMITTED=1
      return 0
    fi
    rm -f -- "$staged"
  fi
  rm -f -- "$root/claims/$id"
  printf '%s\n' 'Could not save the Claude launch profile for the new conversation.' >&2
  return 1
}

# MSYS quotes for the C argv parser, not for cmd.exe. Pass the already quoted
# batch command through a variable that cmd expands once, then clears before
# the batch runs. Disable path and delayed environment expansion.
__mycmux_run_claude_cmd() {
  local shim cmdline arg char slashes i cr lf
  # An exported Bash function crosses the Windows environment block. Keep
  # its source free of literal carriage returns when Git Bash exports it.
  printf -v cr '\r'
  printf -v lf '\n'
  shim="$(cygpath -aw "$1")" || return
  shift
  cmdline="\"$shim\""
  for arg in "$@"; do
    case "$arg" in
      *"$cr"*|*"$lf"*)
        printf '%s\n' 'A Windows batch argument must be on one line.' >&2
        return 2
        ;;
    esac
    cmdline+=' "'
    slashes=""
    for ((i=0; i<${#arg}; i++)); do
      char="${arg:i:1}"
      case "$char" in
        \\) slashes+="\\" ;;
        '"') cmdline+="$slashes$slashes\"\""; slashes="" ;;
        *) cmdline+="$slashes$char"; slashes="" ;;
      esac
    done
    cmdline+="$slashes$slashes\""
  done
  # Only cmd.exe needs the MSYS exclusions. Restore the caller's values
  # before invoking the shim so Git Bash hooks can convert paths again.
  # Use unquoted SET with escaped metacharacters in the single expansion.
  local restore="" name value
  for name in MSYS2_ARG_CONV_EXCL MSYS2_ENV_CONV_EXCL; do
    value="${!name-}"
    restore+="set $name="
    for ((i=0; i<${#value}; i++)); do
      char="${value:i:1}"
      case "$char" in
        "$cr"|"$lf")
          printf '環境変数 %s に改行が含まれています。値を 1 行にしてください。\n' "$name" >&2
          return 2
          ;;
        '^'|'&'|'|'|'<'|'>'|'('|')'|'"') restore+='^' ;;
      esac
      restore+="$char"
    done
    restore+='&'
  done
  MYCMUX_CLAUDE_CMDLINE="$restore$cmdline" MSYS2_ARG_CONV_EXCL='*' MSYS2_ENV_CONV_EXCL=MYCMUX_CLAUDE_CMDLINE \
    cmd.exe /d /s /v:off /c set 'MYCMUX_CLAUDE_CMDLINE=&%MYCMUX_CLAUDE_CMDLINE%'
}

# Ignore exported functions when locating a peer. Git Bash can invoke a batch
# shim by its explicit suffix even when the bare name is absent from PATH.
__mycmux_collab_binary() {
  local name="$1" path suffix
  path="$(type -P "$name")" && { printf '%s' "$path"; return; }
  case "${MSYSTEM:-}:$OSTYPE" in
    ?*:*|*:msys*|*:cygwin*)
      for suffix in .exe .com .cmd .bat; do
        path="$(type -P "$name$suffix")" && { printf '%s' "$path"; return; }
      done
      if [ "$name" = codex ] && [ -f "$APPDATA/npm/codex.cmd" ]; then printf '%s' "$APPDATA/npm/codex.cmd"; return; fi
      ;;
  esac
  if [ "$name" = grok ]; then
    for path in "$HOME/.grok/bin/grok" "$HOME/.grok/bin/grok.exe"; do
      if [ -x "$path" ]; then printf '%s' "$path"; return; fi
    done
  fi
  return 127
}

# agy's installer does not always reach PATH; mycmux's usage readout already looks here.
if [ -n "${LOCALAPPDATA:-}" ] && ! type -P agy >/dev/null 2>&1; then
  __mycmux_agy_dir="$(cygpath -u "$LOCALAPPDATA" 2>/dev/null)/agy/bin"
  if [ -x "$__mycmux_agy_dir/agy.exe" ]; then PATH="$PATH:$__mycmux_agy_dir"; fi
  unset __mycmux_agy_dir
fi

# The .cmd shims keep the Windows process ancestry intact, but they do not
# exist on macOS or Linux, where the agents live on PATH instead.
if __mycmux_is_windows_shell; then
  claude() { __mycmux_launch_claude __mycmux_run_claude_cmd "$HOME/bin/claude.cmd" "$@"; }
  claude-codex() { __mycmux_claude_codex_with_hook "$HOME/bin/claude-codex.cmd" "$@"; }
  codex() {
    local executable="$APPDATA/npm/codex.cmd"
    if [ "${CODEX_COLLAB:-}" = 1 ]; then executable="$(__mycmux_collab_binary codex)" || return 127; fi
    __mycmux_codex_with_pane "$executable" "$@"
  }
else
  claude() {
    local executable
    executable="$(type -P claude 2>/dev/null)" || return 127
    __mycmux_launch_claude "$executable" "$@"
  }
  claude-codex() {
    local executable
    executable="$(type -P claude-codex 2>/dev/null)" || return 127
    __mycmux_claude_codex_with_hook "$executable" "$@"
  }
  codex() {
    local executable
    executable="$(type -P codex 2>/dev/null)" || return 127
    __mycmux_codex_with_pane "$executable" "$@"
  }
fi
__mycmux_grok_with_home() {
  local executable="$1"
  shift
  local home_args=()
  if [ "${MYCMUX_ACCOUNT_HOME_KIND:-}" = "grok" ]; then home_args=(--no-leader); fi
  __mycmux_with_hook_cap grok "$executable" "${home_args[@]}" "$@"
}
__make_uuid() {
  local python
  if command -v uuidgen >/dev/null 2>&1; then
    uuidgen | tr '[:upper:]' '[:lower:]'
  else
    python="$(__mycmux_python)" || return 1
    "$python" - <<'PY' 2>/dev/null
import uuid
print(uuid.uuid4())
PY
  fi
}

# Grok stores one directory per conversation under a percent-encoded cwd bucket:
# ~/.grok/sessions/C%3A%5CUsers%5C.../<session-id>/. Reusing an id that already
# has a directory makes grok exit immediately with "Session ID is already in
# use", so an id has to be checked against every bucket before it is handed over.
# An account tab keeps its conversations under GROK_HOME instead.
__grok_session_id_taken() {
  local id="$1" root="${GROK_HOME:-$HOME/.grok}" bucket
  [ -n "$id" ] || return 0
  [ -d "$root/sessions" ] || return 1
  for bucket in "$root/sessions"/*; do
    [ -d "$bucket/$id" ] && return 0
  done
  return 1
}

# MYCMUX_TAB_ID is stable for the lifetime of a tab, so relaunching grok in the
# same tab would collide with the first launch. Fall back to fresh UUIDs then.
__grok_new_session_id() {
  local candidate
  if [ "${MYCMUX_LAUNCH_TARGET:-}" = grok ] &&
     [[ "${MYCMUX_SESSION_ID:-}" =~ ^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$ ]] &&
     ! __grok_session_id_taken "$MYCMUX_SESSION_ID"; then
    echo "$MYCMUX_SESSION_ID"
    return
  fi
  if [ -n "${MYCMUX_TAB_ID:-}" ] && ! __grok_session_id_taken "$MYCMUX_TAB_ID"; then
    echo "$MYCMUX_TAB_ID"
    return
  fi
  while true; do
    candidate="$(__make_uuid)" || return
    [ -z "$candidate" ] && return
    __grok_session_id_taken "$candidate" && continue
    echo "$candidate"
    return
  done
}

# A hand-typed grok has no conversation id unless one is given. New interactive
# conversations get one, so the tab can be resumed.
__mycmux_grok_launch_args() {
  __MYCMUX_GROK_ARGS=("$@")
  [ "${__MYCMUX_PENDING_LAUNCH_KIND:-}" != grok-picker ] || return 0
  [ -n "${MYCMUX_PANE_SESSION_ID:-}" ] || return 0
  [[ "${MYCMUX_TAB_ID:-}" =~ ^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$ ]] || return 0
  local argument
  for argument in "$@"; do
    case "$argument" in
      --resume|--resume=*|--continue|--continue=*|--session-id|--session-id=*|--single|--single=*|--prompt-file|--prompt-file=*|--prompt-json|--prompt-json=*|--fork|--fork=*|--fork-session|--help|--version|-r*|-c*|-s*|-p*|-h|-v|agent|clone|completions|dashboard|doctor|du|export|help|inspect|leader|login|logout|mcp|memory|models|plugin|sessions|setup|trace|update|usage|v|version|disk-usage|worker|worktree|wrap) return 0 ;;
    esac
  done
  local session_id mapping_dir
  session_id="$(__grok_new_session_id)"
  [ -n "$session_id" ] || return 0
  mapping_dir="${MYCMUX_RUNTIME_DIR:-$HOME/.mycmux}/pane-sessions"
  if ! mkdir -p "$mapping_dir" || ! printf 'grok:%s\n' "$session_id" > "$mapping_dir/$MYCMUX_TAB_ID.txt"; then
    printf '%s\n' 'Grok tab identity could not be registered.' >&2
    return 0
  fi
  __MYCMUX_GROK_ARGS=(--session-id "$session_id" "$@")
}
grok() {
  local executable
  executable="$(__mycmux_collab_binary grok)" || return 127
  __mycmux_grok_launch_args "$@"
  __mycmux_grok_with_home "$executable" "${__MYCMUX_GROK_ARGS[@]}"
}
# Grok Build ships gork beside grok as another name for it; give it the same hooks.
if __mycmux_grok_path="$(__mycmux_collab_binary grok)" && [ -x "${__mycmux_grok_path%/*}/gork" ]; then
  gork() { grok "$@"; }
  export -f gork
fi
unset __mycmux_grok_path
export -f __mycmux_clear_conversation_env __mycmux_collab_binary __mycmux_issue_hook_cap __mycmux_ensure_dispatch_guard __mycmux_with_hook_cap __mycmux_codex_with_pane __mycmux_grok_with_home __make_uuid __grok_session_id_taken __grok_new_session_id __mycmux_grok_launch_args __mycmux_claude_codex_launch_args __mycmux_claude_codex_registers_id __mycmux_claude_codex_with_hook __mycmux_python __mycmux_is_windows_shell __mycmux_launch_claude __mycmux_run_claude_cmd claude claude-codex codex grok

# BEGIN CODEX RESTORE HELPERS
# These helpers are also embedded in the backend's direct Codex supervisor.
__mycmux_codex_restore_report() {
  __MYCMUX_CODEX_REPORT_WRITTEN=0
  local outcome="$1" reason="$2"
  local pane="${MYCMUX_PANE_SESSION_ID:-}" tab="${MYCMUX_TAB_ID:-}"
  [[ "$pane" =~ ^[a-zA-Z0-9_.-]+$ ]] && [ "$pane" != "." ] && [ "$pane" != ".." ] || return 0
  [[ "$tab" =~ ^[0-9a-fA-F-]{36}$ ]] || tab=""
  local directory="${MYCMUX_RUNTIME_DIR:-$HOME/.mycmux}/pane-sessions"
  local path="$directory/$pane.codex-restore.json"
  mkdir -p "$directory" 2>/dev/null || return 0
  [ -d "$path" ] && return 0
  if printf '{"generation":"%s","tab_id":"%s","outcome":"%s","reason":"%s"}\n' "${__MYCMUX_CODEX_REPORT_GENERATION:-}" "$tab" "$outcome" "$reason" > "$path.tmp-$$" 2>/dev/null &&
    mv -f "$path.tmp-$$" "$path" 2>/dev/null; then __MYCMUX_CODEX_REPORT_WRITTEN=1; fi
  return 0
}

__mycmux_drop_codex_restore_mapping() {
  local directory="${MYCMUX_RUNTIME_DIR:-$HOME/.mycmux}/pane-sessions" id
  for id in "${MYCMUX_PANE_SESSION_ID:-}" "${MYCMUX_TAB_ID:-}"; do
    [[ "$id" =~ ^[a-zA-Z0-9_.-]+$ ]] && [ "$id" != "." ] && [ "$id" != ".." ] || continue
    rm -f "$directory/$id.txt" 2>/dev/null
  done
}

__mycmux_codex_restore_invoke() {
  # Do not infer startup failure from a native program's exit status. Preflight
  # is positive evidence that no program could be invoked; 126/127 returned by
  # a program that did run remain ordinary CLI exits.
  __MYCMUX_CODEX_INVOKED=0
  local executable="$1"
  if [ "$executable" = "codex" ]; then
    if __mycmux_is_windows_shell; then
      [ -f "$APPDATA/npm/codex.cmd" ] || return 127
    else
      type -P codex >/dev/null 2>&1 || return 127
    fi
  elif [[ "$executable" == */* ]]; then
    [ -f "$executable" ] && [ -x "$executable" ] || return 127
  else
    command -v "$executable" >/dev/null 2>&1 || return 127
  fi
  __MYCMUX_CODEX_INVOKED=1
  if [ "${#__MYCMUX_CODEX_FRESH_CMD[@]}" -gt 0 ]; then
    # A direct executable bypasses the normal codex launcher function.
    __mycmux_with_hook_cap codex "$@"
  else
    MYCMUX_LAUNCH_KIND="${__MYCMUX_PENDING_LAUNCH_KIND:-}" "$@"
  fi
}

__mycmux_restore_codex() {
  local launch_kind="${MYCMUX_LAUNCH_KIND:-}"
  local requested="${MYCMUX_SESSION_ID:-}" reason="${MYCMUX_CODEX_RESTORE_REASON:-}" code
  __MYCMUX_CODEX_REPORT_GENERATION="${MYCMUX_CODEX_RESTORE_GENERATION:-}"
  unset MYCMUX_RESUME MYCMUX_SESSION_ID MYCMUX_AGENT_KIND MYCMUX_RESUME_FORK MYCMUX_CODEX_RESTORE_REASON MYCMUX_CODEX_RESTORE_GENERATION MYCMUX_LAUNCH_KIND MYCMUX_LAUNCH_TARGET
  if [ -z "$reason" ]; then
    if [ -z "$requested" ]; then reason=missing-id
    elif ! [[ "$requested" =~ ^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$ ]]; then reason=malformed-id
    fi
  fi
  if [ -z "$reason" ]; then
    __MYCMUX_PENDING_LAUNCH_KIND=resume
    __write_session_mapping "$MYCMUX_PANE_SESSION_ID" codex "$requested"
    if [ "${#__MYCMUX_CODEX_RESUME_CMD[@]}" -gt 0 ]; then
      __mycmux_codex_restore_invoke "${__MYCMUX_CODEX_RESUME_CMD[@]}"
    else
      __mycmux_codex_restore_invoke codex resume --no-alt-screen "$requested"
    fi
    code=$?
    if [ "$__MYCMUX_CODEX_INVOKED" = "1" ]; then
      if [ "$code" = "0" ]; then __mycmux_codex_restore_report completed cli-exit
      else
        __mycmux_codex_restore_report exited cli-exit
        printf '  Codex が終了しました（終了コード %s）。シェルに戻ります。\n' "$code"
      fi
      if [ "$__MYCMUX_CODEX_REPORT_WRITTEN" != "1" ]; then
        printf '%s\n' '  Codex の会話を開き直した結果を記録できませんでした。シェルに戻ります。'
      fi
      unset __MYCMUX_PENDING_LAUNCH_KIND
      return 0
    fi
    reason=spawn-failed
  fi
  if [ "${MYCMUX_ACCOUNT_HOME_KIND:-}" = "codex" ]; then
    printf '%s\n' '  このタブのアカウントで Codex を起動できませんでした（codex コマンドが見つからないか、実行できません）。ほかのアカウントでは起動していません。codex コマンドを直してから、このタブを開き直してください。'
    unset __MYCMUX_PENDING_LAUNCH_KIND
    return 1
  fi
  if [ "$launch_kind" = list-resume ]; then
    if [ "$reason" = spawn-failed ]; then
      printf '%s\n' '  Codex を起動できませんでした。設定を確認して、一覧からもう一度開いてください。'
    else
      printf '%s\n' '  この会話の記録が見つかりません。一覧を更新してください。'
    fi
    unset __MYCMUX_PENDING_LAUNCH_KIND
    return 0
  fi
  __mycmux_drop_codex_restore_mapping
  __mycmux_codex_restore_report downgrade "$reason"
  if [ "$__MYCMUX_CODEX_REPORT_WRITTEN" != "1" ]; then
    printf '%s\n' '  Codex の会話を開き直した結果を記録できませんでした。シェルに戻ります。'
    unset __MYCMUX_PENDING_LAUNCH_KIND
    return 0
  fi
  printf '%s\n' '  前の会話を開けませんでした。新しい会話を始めます。'
  __MYCMUX_PENDING_LAUNCH_KIND=new
  # Keep the base tracking and trusted-identity contract. This restore
  # helper does not add a new capture or persistence authority.
  if declare -F __track_codex_session >/dev/null; then __track_codex_session "$MYCMUX_PANE_SESSION_ID" & fi
  if [ "${#__MYCMUX_CODEX_FRESH_CMD[@]}" -gt 0 ]; then
    __mycmux_codex_restore_invoke "${__MYCMUX_CODEX_FRESH_CMD[@]}"
  else
    __mycmux_codex_restore_invoke codex --no-alt-screen
  fi
  code=$?
  if [ "$__MYCMUX_CODEX_INVOKED" != "1" ] || [ "$code" != "0" ]; then
    __mycmux_codex_restore_report fresh-failed "$reason"
    printf '  新しい会話も続けられませんでした（終了コード %s）。シェルに戻ります。\n' "$code"
  else
    __mycmux_codex_restore_report fresh-completed "$reason"
  fi
  if [ "$__MYCMUX_CODEX_REPORT_WRITTEN" != "1" ]; then
    printf '%s\n' '  Codex の会話を開き直した結果を記録できませんでした。シェルに戻ります。'
  fi
  unset __MYCMUX_PENDING_LAUNCH_KIND
  return 0
}
# END CODEX RESTORE HELPERS

if [ "${MYCMUX_HOOK_WRAPPERS_ONLY:-}" = "1" ]; then
  return 0 2>/dev/null || exit 0
fi

if [ "${MYCMUX_LAUNCH_TARGET:-}" = shell ]; then
  unset MYCMUX_RESUME MYCMUX_SESSION_ID MYCMUX_AGENT_KIND MYCMUX_RESUME_FORK
  unset MYCMUX_LAUNCH_MODEL MYCMUX_LAUNCH_EFFORT MYCMUX_LAUNCH_KIND
  __mycmux_terminal_shell
  return 0 2>/dev/null || exit 0
fi

__write_session_mapping() {
  local pane_id="$1"
  local kind="$2"
  local session_id="$3"
  local mapping_id="$pane_id"
  if [[ "${MYCMUX_TAB_ID:-}" =~ ^[0-9a-fA-F-]{36}$ ]]; then
    mapping_id="$MYCMUX_TAB_ID"
  fi
  local runtime_dir="${MYCMUX_RUNTIME_DIR:-$HOME/.mycmux}"
  [ -z "$mapping_id" ] || [ -z "$session_id" ] && return
  local map_dir="$runtime_dir/pane-sessions"
  mkdir -p "$map_dir" 2>/dev/null
  if [ -n "$kind" ]; then
    echo "$kind:$session_id" > "$map_dir/$mapping_id.txt"
  else
    echo "$session_id" > "$map_dir/$mapping_id.txt"
  fi
}

# Claude Code's own project-key rule, as one Python definition both callers
# below prepend to their script. Read out of the shipped binary (2.1.274):
#
#   function K9(e){let r=0;for(let n=0;n<e.length;n++)r=(r<<5)-r+e.charCodeAt(n)|0;return r}
#   var F9=200; function k(e){return e.replace(/[^a-zA-Z0-9]/g,"-")}
#   function JA(e){let n=k(e);if(n.length<=F9)return n;return`${n.slice(0,F9)}-${Math.abs(K9(e)).toString(36)}`}
#
# The regex has no `u` flag, so it works on UTF-16 code units: a non-BMP
# character becomes two dashes and costs two of the 200. Without the
# truncation, a deep Japanese path resolved to a directory Claude never wrote
# and every resume from it failed.
__claude_key_py() {
  cat <<'PY'
import re

def claude_project_key(cwd):
    cwd = cwd.rstrip("/\\")
    if re.match(r"^/[a-zA-Z]/", cwd):
        cwd = f"{cwd[1].upper()}:{cwd[2:]}"
    data = cwd.encode("utf-16-le")
    units = [data[i] | (data[i + 1] << 8) for i in range(0, len(data), 2)]
    mangled = "".join(
        chr(unit)
        if unit < 128 and (chr(unit).isalnum() or chr(unit) == "-")
        else "-"
        for unit in units
    )
    if len(mangled) <= 200:
        return mangled
    hash_value = 0
    for unit in units:
        hash_value = (hash_value * 31 + unit) & 0xFFFFFFFF
    if hash_value >= 0x80000000:
        hash_value -= 0x100000000
    hash_value = abs(hash_value)
    digits = "0123456789abcdefghijklmnopqrstuvwxyz"
    suffix = ""
    while hash_value:
        suffix = digits[hash_value % 36] + suffix
        hash_value //= 36
    return f"{mangled[:200]}-{suffix or '0'}"
PY
}

__claude_project_key() {
  local path="$1"
  local python
  python="$(__mycmux_python)" || return 1
  {
    __claude_key_py
    cat <<'PY'
import os

print(claude_project_key(os.environ.get("MYCMUX_CLAUDE_PROJECT_PATH", "")), end="")
PY
  } | PYTHONIOENCODING=utf-8 MYCMUX_CLAUDE_PROJECT_PATH="$path" "$python" - 2>/dev/null
}

__get_claude_project_dir() {
  local mangled
  mangled="$(__claude_project_key "$(pwd)")"
  echo "$HOME/.claude/projects/$mangled"
}

__find_claude_session_file() {
  local session_id="$1"
  local python
  [[ "$session_id" =~ ^[0-9a-fA-F-]{36}$ ]] || return 1
  local root="${2:-$HOME/.claude/projects}"
  [ -d "$root" ] || return 1
  # Git Bash skips automatic environment path conversion for an apostrophe.
  case "${OSTYPE:-}" in
    msys*|cygwin*) root="$(cygpath -aw "$root")" || return 1 ;;
  esac
  python="$(__mycmux_python)" || return 1
  PYTHONIOENCODING=utf-8 MYCMUX_CLAUDE_PROJECTS_ROOT="$root" MYCMUX_CLAUDE_SESSION_ID="$session_id" "$python" - <<'PY' 2>/dev/null
import os
from pathlib import Path

root = Path(os.environ.get("MYCMUX_CLAUDE_PROJECTS_ROOT", ""))
session_id = os.environ.get("MYCMUX_CLAUDE_SESSION_ID", "")
candidates = []
try:
    for project_dir in root.iterdir():
        candidate = project_dir / f"{session_id}.jsonl"
        if not project_dir.is_dir() or not candidate.is_file():
            continue
        stat = candidate.stat()
        candidates.append((stat.st_mtime_ns, stat.st_size, str(candidate)))
except OSError:
    pass
if candidates:
    print(max(candidates)[2])
else:
    raise SystemExit(1)
PY
}

__claude_session_cwd() {
  local session_file="$1"
  local python
  python="$(__mycmux_python)" || return 1
  {
    __claude_key_py
    cat <<'PY'
import json
import os
from pathlib import Path

path = os.environ.get("MYCMUX_CLAUDE_SESSION_FILE", "")
project_key = Path(path).parent.name

try:
    with open(path, "r", encoding="utf-8-sig") as handle:
        for line in handle:
            try:
                value = json.loads(line)
            except (TypeError, ValueError):
                continue
            cwd = value.get("cwd")
            if isinstance(cwd, str) and cwd.strip() and claude_project_key(cwd) == project_key:
                print(cwd)
                break
except OSError:
    pass
PY
  } | PYTHONIOENCODING=utf-8 MYCMUX_CLAUDE_SESSION_FILE="$session_file" "$python" - 2>/dev/null
}

# $2 = claude-codex looks in that wrapper's own transcript store.
__prepare_claude_resume() {
  local session_id="$1"
  local root="$HOME/.claude/projects" project_dir_of=__get_claude_project_dir
  if [ "${2:-}" = claude-codex ]; then
    root="$HOME/.claude-codex/config/projects"
    project_dir_of=__get_claude_codex_project_dir
  fi
  local session_file
  session_file="$(__find_claude_session_file "$session_id" "$root")" || return 1
  local session_cwd
  session_cwd="$(__claude_session_cwd "$session_file")"
  if __mycmux_is_windows_shell && [[ "$session_cwd" =~ ^([a-zA-Z]):[\\/](.*)$ ]]; then
    local drive
    __mycmux_lower_ascii_into "${BASH_REMATCH[1]}"
    drive="$__MYCMUX_LOWER_RESULT"
    local rest="${BASH_REMATCH[2]//\\//}"
    session_cwd="/$drive/$rest"
  fi
  [ -d "$session_cwd" ] || return 1
  cd "$session_cwd" 2>/dev/null || return 1
  local current_project_dir
  current_project_dir="$("$project_dir_of")"
  [ -f "$current_project_dir/$session_id.jsonl" ]
}

__get_claude_codex_project_dir() {
  local mangled
  mangled="$(__claude_project_key "$(pwd)")"
  echo "$HOME/.claude-codex/config/projects/$mangled"
}

# The --backend a claude-codex conversation was started with, if it was recorded.
__mycmux_claude_codex_saved_backend() {
  [[ "$1" =~ ^[0-9a-fA-F-]{36}$ ]] || return 0
  local record="${MYCMUX_RUNTIME_DIR:-$HOME/.mycmux}/claude-codex-backend/$1" backend=""
  [ -f "$record" ] || return 0
  IFS= read -r backend < "$record"
  backend="${backend%$'\r'}"
  case "$backend" in gpt|claude|gemini|fugu|fcc) printf '%s' "$backend" ;; esac
}

# Print one unclaimed candidate under $1 matching name pattern $2 only when it
# was written at or after epoch $3, its recorded CWD matches $6, and no other
# pane already maps that session id. $4 caps the search depth (empty = recursive).
# Session trackers guess which log belongs to the pane they just launched; a
# file that predates the launch cannot be that log, and attributing it would
# bind the pane to somebody else's session. No mapping is safer than a wrong or
# ambiguous one, so zero or multiple candidates yield nothing.
__single_unclaimed_session_since() {
  local dir="$1"
  local pattern="$2"
  local since="$3"
  local depth="$4"
  local pane_id="$5"
  local kind="$6"
  local launch_cwd="$7"
  local runtime_dir="${MYCMUX_RUNTIME_DIR:-$HOME/.mycmux}"
  local python
  python="$(__mycmux_python)" || return 1
  PYTHONIOENCODING=utf-8 MYCMUX_TRACK_DIR="$dir" MYCMUX_TRACK_PATTERN="$pattern" MYCMUX_TRACK_SINCE="$since" MYCMUX_TRACK_DEPTH="$depth" MYCMUX_TRACK_PANE_ID="$pane_id" MYCMUX_TRACK_KIND="$kind" MYCMUX_TRACK_CWD="$launch_cwd" MYCMUX_TRACK_RUNTIME_DIR="$runtime_dir" "$python" - <<'PY' 2>/dev/null
import json
import os
import re
from pathlib import Path

def normalize_cwd(value):
    if not isinstance(value, str) or not value.strip():
        return None
    value = value.strip()
    if re.match(r"^/[A-Za-z]/", value):
        value = f"{value[1].upper()}:{value[2:]}"
    try:
        value = os.path.realpath(value)
    except OSError:
        pass
    value = value.replace("/", "\\").rstrip("\\/")
    return value.lower()

root = Path(os.environ["MYCMUX_TRACK_DIR"])
pattern = os.environ["MYCMUX_TRACK_PATTERN"]
depth = os.environ["MYCMUX_TRACK_DEPTH"]
try:
    since = float(os.environ["MYCMUX_TRACK_SINCE"])
except (TypeError, ValueError):
    raise SystemExit
pane_id = os.environ["MYCMUX_TRACK_PANE_ID"]
kind = os.environ["MYCMUX_TRACK_KIND"]
expected_cwd = normalize_cwd(os.environ["MYCMUX_TRACK_CWD"])
if not expected_cwd:
    raise SystemExit

try:
    paths = root.rglob(pattern) if not depth else root.glob(pattern)
    files = [path for path in paths if path.is_file() and path.stat().st_mtime >= since]
except OSError:
    raise SystemExit

claimed = set()
map_dir = Path(os.environ["MYCMUX_TRACK_RUNTIME_DIR"]) / "pane-sessions"
try:
    for mapping_file in map_dir.glob("*.txt"):
        if mapping_file.stem == pane_id:
            continue
        match = re.match(r"^(?:claude|codex|claude-codex):(.+?)\s*$", mapping_file.read_text(encoding="utf-8-sig"))
        if match:
            claimed.add(match.group(1))
except OSError:
    pass

candidates = []
for path in files:
    cwd = None
    try:
        with path.open(encoding="utf-8-sig", newline="") as handle:
            if kind == "codex":
                try:
                    header = next(handle)
                    if not header.endswith("\n"):
                        continue
                    payload = json.loads(header).get("payload") or {}
                    if payload.get("originator") == "mycmux":
                        continue
                    cwd = payload.get("cwd")
                except (StopIteration, TypeError, ValueError):
                    continue
            else:
                for index, line in enumerate(handle):
                    if index >= 32:
                        break
                    try:
                        value = json.loads(line)
                    except (TypeError, ValueError):
                        continue
                    cwd = value.get("cwd")
                    if cwd:
                        break
    except OSError:
        continue
    if normalize_cwd(cwd) != expected_cwd:
        continue
    if kind == "codex":
        match = re.search(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", path.stem)
        session_id = match.group(0) if match else None
    else:
        session_id = path.stem
    if session_id and session_id not in claimed:
        candidates.append(session_id)

if len(candidates) == 1:
    print(candidates[0])
PY
}

# Wait for the log of the pane that was just launched, bounded.
#
# A single fixed 4s wait was wrong in both directions: it expired while the user
# was still choosing in the `--resume` picker (the session file did not exist
# yet, so no mapping was ever written and the pane's chat column stayed empty),
# and it waited the full 4s even when the log had already appeared. Poll
# instead: stop at the first tick where exactly one unclaimed candidate exists,
# and give up at the timeout so a backgrounded tracker can never linger. The
# "exactly one" rule is not relaxed — a wrong mapping is worse than none — and
# `$since` still rejects every log that predates the launch.
#
# Overridable through the environment so the contract test can drive the loop
# without waiting minutes; the launcher itself never sets them.
__poll_single_unclaimed_session() {
  local dir="$1" pattern="$2" since="$3" depth="$4" pane_id="$5" kind="$6" launch_cwd="$7"
  local interval="${__MYCMUX_TRACK_INTERVAL:-2}"
  local timeout="${__MYCMUX_TRACK_TIMEOUT:-120}"
  # The launcher inherits the pane's environment, so both values are validated
  # here: a non-numeric override would make the bound test below error out and
  # turn this into the unbounded wait it exists to prevent.
  case "$interval" in ''|*[!0-9]*) interval=2 ;; esac
  [ "$interval" -lt 1 ] && interval=1
  case "$timeout" in ''|*[!0-9]*) timeout=120 ;; esac
  local waited=0 session_id=""
  while :; do
    sleep "$interval"
    waited=$((waited + interval))
    session_id=$(__single_unclaimed_session_since "$dir" "$pattern" "$since" "$depth" "$pane_id" "$kind" "$launch_cwd")
    if [ -n "$session_id" ]; then
      printf '%s\n' "$session_id"
      return 0
    fi
    if [ "$waited" -ge "$timeout" ]; then
      return 1
    fi
  done
}

__track_latest_jsonl_in_dir() {
  local pane_id="$1"
  local project_dir="$2"
  local kind="$3"
  [ -z "$pane_id" ] && return
  [ ! -d "$project_dir" ] && return

  local started_at
  started_at=$(date +%s)
  local launch_cwd
  launch_cwd="$(pwd)"
  local session_id
  session_id=$(__poll_single_unclaimed_session "$project_dir" '*.jsonl' "$started_at" 1 "$pane_id" "$kind" "$launch_cwd")
  if [ -n "$session_id" ]; then
    __write_session_mapping "$pane_id" "$kind" "$session_id"
  fi
}

__track_claude_session() {
  __track_latest_jsonl_in_dir "$1" "$(__get_claude_project_dir)" "claude"
}

# $1 is the pane; the rest are the arguments claude-codex is started with.
__track_claude_codex_session() {
  local pane_id="$1"
  shift
  __mycmux_claude_codex_registers_id "$@" && return
  __track_latest_jsonl_in_dir "$pane_id" "$(__get_claude_codex_project_dir)" "claude-codex"
}

__track_codex_session() {
  local pane_id="$1"
  [ -z "$pane_id" ] && return

  # An account tab keeps its sessions under CODEX_HOME.
  local sessions_dir="${CODEX_HOME:-$HOME/.codex}/sessions"
  [ ! -d "$sessions_dir" ] && return

  local started_at
  started_at=$(date +%s)
  local launch_cwd
  launch_cwd="$(pwd)"
  local session_id
  session_id=$(__poll_single_unclaimed_session "$sessions_dir" 'rollout-*.jsonl' "$started_at" "" "$pane_id" "codex" "$launch_cwd")
  if [ -n "$session_id" ]; then
    __write_session_mapping "$pane_id" "codex" "$session_id"
  fi
}

__track_command_session() {
  local cmd="$1"
  local pane_id="$2"
  [ -z "$pane_id" ] && return

  # Only the executable says which CLI this is: a model name such as
  # claude-opus-5-5 (agy) or openai-codex/gpt (omp) must not start a tracker.
  # Grok receives an explicit id before launch and is not tracked here.
  local words=()
  read -ra words <<< "$cmd"
  local leaf="${words[0]##*/}"
  leaf="${leaf%.cmd}"
  leaf="${leaf%.exe}"
  # A command that already carries --session-id owns its mapping; a follow-up
  # tracker would overwrite it with whatever jsonl happened to be newest.
  # Mirrors the guard in launcher.ps1 Start-MycmuxCommandSessionTracking.
  local owns_id=0
  case " $cmd " in
    *" --session-id "*|*" --session-id="*) owns_id=1 ;;
  esac
  case "$leaf" in
    claude-codex) [ "$owns_id" = 1 ] || __track_claude_codex_session "$pane_id" "${words[@]:1}" & ;;
    claude) [ "$owns_id" = 1 ] || __track_claude_session "$pane_id" & ;;
    codex) __track_codex_session "$pane_id" & ;;
  esac
}

__stable_new_session_id() {
  local project_dir="${1:-}" random="${2:-${__MYCMUX_CLAUDE_FRESH:-}}" candidate root
  root="${MYCMUX_RUNTIME_DIR:-$HOME/.mycmux}/claude-launch"
  mkdir -p "$root/claims" || return 1
  candidate="$(printf %s "${MYCMUX_TAB_ID:-}" | tr A-F a-f)"
  while true; do
    if [ "$random" = 1 ] || ! [[ "$candidate" =~ ^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$ ]]; then
      candidate="$(__make_uuid)" || return 1
      [ -n "$candidate" ] || return 1
    fi
    if [ ! -e "$root/sessions/$candidate" ] && [ ! -e "$root/required/$candidate" ] &&
       { [ -z "$project_dir" ] || [ ! -e "$project_dir/$candidate.jsonl" ]; } &&
       ! __find_claude_session_file "$candidate" >/dev/null 2>&1; then
      if (set -C; : > "$root/claims/$candidate") 2>/dev/null; then
        printf '%s\n' "$candidate"
        return 0
      fi
      [ -e "$root/claims/$candidate" ] || { printf 'Could not reserve %s in %s\n' "$candidate" "$root/claims" >&2; return 1; }
    fi
    random=1
  done
}

__claude_needs_new_session_id() {
  local cmd="$1"
  case "$cmd" in
    claude|claude\ *) ;;
    *) return 1 ;;
  esac

  case " $cmd " in
    *" --resume "*|*" --resume="*|*" --continue "*|*" --continue="*|*" --session-id "*|*" --session-id="*|*" -r "*|*" -r="*)
      return 1
      ;;
  esac

  return 0
}

__grok_needs_new_session_id() {
  local cmd="$1"
  case "$cmd" in
    grok|grok\ *) ;;
    *) return 1 ;;
  esac

  case " $cmd " in
    *" --resume "*|*" --resume="*|*" --continue "*|*" --continue="*|*" --session-id "*|*" --session-id="*|*" -r "*|*" -r="*|*" -c "*|*" -c="*|*" -s "*|*" -s="*)
      return 1
      ;;
  esac

  return 0
}

__trust_claude_cwd() {
  [ "$MYCMUX_DISABLE_CLAUDE_AUTO_TRUST" = "1" ] && return
  # A test profile leaves the settings of the installed app alone.
  [ "$MYCMUX_TEST_PROFILE" = "1" ] && return
  local cwd python
  cwd="$(pwd -W 2>/dev/null || pwd)"
  cwd="${cwd//\\//}"
  cwd="${cwd%/}"
  [ -z "$cwd" ] && return
  python="$(__mycmux_python)" || return 1
  MYCMUX_CLAUDE_TRUST_CWD="$cwd" "$python" - <<'PY' 2>/dev/null
import json
import os
from pathlib import Path

cwd = os.environ.get("MYCMUX_CLAUDE_TRUST_CWD", "").replace("\\", "/").rstrip("/")
home = Path.home()
path = home / ".claude.json"
if not cwd or not path.exists():
    raise SystemExit(0)

with path.open("r", encoding="utf-8") as f:
    data = json.load(f)

projects = data.setdefault("projects", {})
project = projects.setdefault(cwd, {
    "allowedTools": [],
    "mcpContextUris": [],
    "mcpServers": {},
    "enabledMcpjsonServers": [],
    "disabledMcpjsonServers": [],
    "hasTrustDialogAccepted": True,
    "projectOnboardingSeenCount": 0,
    "hasClaudeMdExternalIncludesApproved": False,
    "hasClaudeMdExternalIncludesWarningShown": False,
    "exampleFiles": [],
})
if project.get("hasTrustDialogAccepted") is True:
    raise SystemExit(0)

project["hasTrustDialogAccepted"] = True
tmp_path = path.with_suffix(".json.mycmux.tmp")
with tmp_path.open("w", encoding="utf-8") as f:
    json.dump(data, f, ensure_ascii=False, indent=2)
    f.write("\n")
os.replace(tmp_path, path)
PY
}

__open_menu_fd() {
  if [ -n "${__CMUX_MENU_FD:-}" ]; then
    return
  fi
  # Opening /dev/tty as a second descriptor breaks Grok Build's TUI: after the
  # menu has done it, grok starts and runs normally (MCP up, session created,
  # slash commands advertised) but never paints a single frame, and the pane
  # sits on "Starting..." forever. Closing the descriptor again before launching
  # does not undo it — under MSYS the damage is done by the open itself, and it
  # outlives the menu, so even typing `grok` at the shell afterwards stays blank.
  # Claude and Codex are unaffected, which is why this went unnoticed until Grok
  # was added. stdin is the pane's console in every mycmux pane, so read it
  # directly and keep /dev/tty out of the picture.
  __CMUX_MENU_FD=0
}

# メニュー用の1入力イベント読み取り (キーボード専用)。
# 結果: __MENU_EVENT = eof/up/down/enter/quit/esc/slash/dirkey/ankenkey/digit/none
#       __MENU_DIGIT (digit時)
__read_menu_event() {
  __MENU_EVENT=none; __MENU_DIGIT=""
  local key k2 k3
  if ! IFS= read -rsn1 -u "$__CMUX_MENU_FD" key; then
    __MENU_EVENT=eof; return
  fi
  case "$key" in
    $'\x1b')
      # 続きが 0.1s 来なければ Esc 単押し (矢印キーは ESC [ ... が即続く)
      if ! __mycmux_read_key_with_timeout k2 0.1; then
        __MENU_EVENT=esc; return
      fi
      __mycmux_read_key_with_timeout k3 0.1 || return
      case "${k2}${k3}" in
        '[A'|'OA') __MENU_EVENT=up ;;
        '[B'|'OB') __MENU_EVENT=down ;;
        '[C'|'OC') __MENU_EVENT=right ;;
      esac
      ;;
    k|K) __MENU_EVENT=up ;;
    j|J) __MENU_EVENT=down ;;
    '') __MENU_EVENT=enter ;;
    q|Q) __MENU_EVENT=quit ;;
    /) __MENU_EVENT=slash ;;
    d|D) __MENU_EVENT=dirkey ;;
    a|A) __MENU_EVENT=ankenkey ;;
    m|M) __MENU_EVENT=right ;;
    [0-9]) __MENU_EVENT=digit; __MENU_DIGIT="$key" ;;
  esac
}

__prompt_custom_command() {
  __open_menu_fd
  printf "\033[H\033[2J" >&$__CMUX_MENU_FD
  echo "  Command: (e.g. claude --resume sid:xxx, codex resume --last)" >&$__CMUX_MENU_FD
  echo "" >&$__CMUX_MENU_FD
  printf "  > " >&$__CMUX_MENU_FD
  IFS= read -ru "$__CMUX_MENU_FD" cmd
}

__ensure_fugu_env() {
  [ -n "${FUGU_API_KEY:-}" ] && return
  if command -v powershell.exe >/dev/null 2>&1; then
    local value
    value=$(powershell.exe -NoLogo -NoProfile -Command "[Environment]::GetEnvironmentVariable('FUGU_API_KEY', 'User')" 2>/dev/null | tr -d '\r')
    if [ -n "$value" ]; then
      export FUGU_API_KEY="$value"
    fi
  fi
}

# --- 起動スペック (model / effort) -------------------------------------------
# GUI の New Workspace とランチャーのモデル選択が、同じ変換をここに集まる。
# Saved launch values also apply to Claude resume and fresh recovery.
__MYCMUX_LAUNCH_MODEL=""
__MYCMUX_LAUNCH_EFFORT=""

# コマンドラインにそのまま載る値なので、フラグと誤認されない形だけ通す。
# src/lib/agentCatalog.ts の sanitizeLaunchSpecValue と同じ規則。
__launch_spec_value() {
  # `[A-Za-z0-9]` in a bracket expression is collation-dependent. Under a
  # UTF-8 locale bash folds characters into that range — U+212A KELVIN SIGN
  # reads as `K` — so a non-ASCII model name walked straight through both
  # checks below and landed on the command line. Pin the C locale for the
  # length of this function so the ranges mean exactly ASCII.
  #
  # Do NOT "fix" this by reaching for `[[:alnum:]]` instead: that is worse.
  # A UTF-8 locale classifies U+212A as alphanumeric, so the POSIX class
  # accepts it whatever the range would have done — measured 2026-09-19,
  # alongside `=~ ^[A-Za-z0-9]` and enumerated alternatives, which both
  # reject it. The locale pin is what does the work here.
  local LC_ALL=C
  local value="$1"
  # 前後の空白を落としてから見る (launcher.ps1 の .Trim() と揃える)
  value="${value#"${value%%[![:space:]]*}"}"
  value="${value%"${value##*[![:space:]]}"}"
  [ -z "$value" ] && { printf ''; return 0; }
  [ "${#value}" -gt 128 ] && { printf ''; return 0; }
  case "$value" in
    [A-Za-z0-9]*) ;;
    *) printf ''; return 0 ;;
  esac
  # `/` is allowed for claude-codex's gateway picker ids (anthropic/gateway/...).
  case "$value" in
    *[!A-Za-z0-9._/-]*) printf ''; return 0 ;;
  esac
  printf '%s' "$value"
  return 0
}

# 読んだら env から消す。以降の子プロセスへ漏らさないため。
__read_launch_spec_from_env() {
  __MYCMUX_LAUNCH_MODEL="$(__launch_spec_value "${MYCMUX_LAUNCH_MODEL:-}")"
  __MYCMUX_LAUNCH_EFFORT="$(__launch_spec_value "${MYCMUX_LAUNCH_EFFORT:-}")"
  # Quoted into the eval'd launch line, so nothing that could end the quote.
  case "${MYCMUX_LAUNCH_SKILL:-}" in
    *[\'[:space:][:cntrl:]]*) __MYCMUX_LAUNCH_SKILL="" ;;
    /?*) __MYCMUX_LAUNCH_SKILL="$MYCMUX_LAUNCH_SKILL" ;;
    *) __MYCMUX_LAUNCH_SKILL="" ;;
  esac
  unset MYCMUX_LAUNCH_MODEL MYCMUX_LAUNCH_EFFORT MYCMUX_LAUNCH_SKILL
  return 0
}

# フラグは実行ファイルの直後に挟む。末尾に足すと `codex resume <id>` の位置引数を
# 飲み込んでしまう。
# Keep resolved paths, including spaces, out of eval's command text.
__mycmux_cursor() {
  local exe=""
  case "$__MYCMUX_PLATFORM" in
    windows)
      local installed="${LOCALAPPDATA//\\//}/cursor-agent/cursor-agent.cmd"
      [ -n "${LOCALAPPDATA:-}" ] && [ -f "$installed" ] && exe="$installed"
      ;;
  esac
  [ -n "$exe" ] || exe="$(type -P cursor-agent 2>/dev/null)"
  if [ -z "$exe" ] && [ "$__MYCMUX_PLATFORM" != windows ] && [ -x "$HOME/.local/bin/cursor-agent" ]; then
    exe="$HOME/.local/bin/cursor-agent"
  fi
  if [ -z "$exe" ]; then
    if [ "$__MYCMUX_PLATFORM" = windows ]; then
      printf '%s\n' "Cursor CLI が見つかりません。PowerShell で irm 'https://cursor.com/install?win32=true' | iex を実行してください。"
    else
      printf '%s\n' 'Cursor CLI が見つかりません。curl https://cursor.com/install -fsS | bash で入れてください。'
    fi
    return 1
  fi
  (
    if [ "$__MYCMUX_PLATFORM" = windows ]; then
      unset MSYSTEM EXEPATH
      export SHELL=powershell
    fi
    "$exe" "$@"
  )
}

__add_launch_spec_to_cmd() {
  local cmd="$1"
  if [ -z "$cmd" ] || { [ -z "$__MYCMUX_LAUNCH_MODEL" ] && [ -z "$__MYCMUX_LAUNCH_EFFORT" ]; }; then
    printf '%s' "$cmd"
    return 0
  fi
  local head="${cmd%% *}"
  local rest="${cmd#"$head"}"
  local leaf="${head##*/}"
  local extra=""
  case "$leaf" in
    claude|claude-codex)
      [ -n "$__MYCMUX_LAUNCH_MODEL" ] && extra="$extra --model $__MYCMUX_LAUNCH_MODEL"
      [ -n "$__MYCMUX_LAUNCH_EFFORT" ] && extra="$extra --effort $__MYCMUX_LAUNCH_EFFORT"
      ;;
    codex)
      [ -n "$__MYCMUX_LAUNCH_MODEL" ] && extra="$extra --model $__MYCMUX_LAUNCH_MODEL"
      # codex に native な effort フラグは無い (config 上書きで渡す)
      [ -n "$__MYCMUX_LAUNCH_EFFORT" ] && extra="$extra -c model_reasoning_effort=$__MYCMUX_LAUNCH_EFFORT"
      ;;
    grok)
      [ -n "$__MYCMUX_LAUNCH_MODEL" ] && extra="$extra --model $__MYCMUX_LAUNCH_MODEL"
      [ -n "$__MYCMUX_LAUNCH_EFFORT" ] && extra="$extra --reasoning-effort $__MYCMUX_LAUNCH_EFFORT"
      ;;
    agy)
      [ -n "$__MYCMUX_LAUNCH_MODEL" ] && extra="$extra --model $__MYCMUX_LAUNCH_MODEL"
      [ -n "$__MYCMUX_LAUNCH_EFFORT" ] && extra="$extra --effort $__MYCMUX_LAUNCH_EFFORT"
      ;;
    cursor-agent|cursor-agent.cmd|cursor-agent.exe)
      [ -n "$__MYCMUX_LAUNCH_MODEL" ] && extra="$extra --model $__MYCMUX_LAUNCH_MODEL"
      ;;
    omp|omp.exe)
      [ -n "$__MYCMUX_LAUNCH_MODEL" ] && extra="$extra --model $__MYCMUX_LAUNCH_MODEL"
      [ -n "$__MYCMUX_LAUNCH_EFFORT" ] && extra="$extra --thinking $__MYCMUX_LAUNCH_EFFORT"
      ;;
    *)
      printf '%s' "$cmd"
      return 0
      ;;
  esac
  printf '%s%s%s' "$head" "$extra" "$rest"
  return 0
}

# Handoff commands carry paths and prompts as separate argv entries. Keep the
# launch flags in an array so neither shell expansion nor eval can alter them.
__handoff_with_launch_spec() {
  local head="$1"
  shift
  __MYCMUX_HANDOFF_CMD=("$head")
  case "${head##*/}" in
    claude|claude-codex|agy)
      [ -n "$__MYCMUX_LAUNCH_MODEL" ] && __MYCMUX_HANDOFF_CMD+=(--model "$__MYCMUX_LAUNCH_MODEL")
      [ -n "$__MYCMUX_LAUNCH_EFFORT" ] && __MYCMUX_HANDOFF_CMD+=(--effort "$__MYCMUX_LAUNCH_EFFORT")
      ;;
    codex)
      [ -n "$__MYCMUX_LAUNCH_MODEL" ] && __MYCMUX_HANDOFF_CMD+=(--model "$__MYCMUX_LAUNCH_MODEL")
      [ -n "$__MYCMUX_LAUNCH_EFFORT" ] && __MYCMUX_HANDOFF_CMD+=(-c "model_reasoning_effort=$__MYCMUX_LAUNCH_EFFORT")
      ;;
    grok)
      [ -n "$__MYCMUX_LAUNCH_MODEL" ] && __MYCMUX_HANDOFF_CMD+=(--model "$__MYCMUX_LAUNCH_MODEL")
      [ -n "$__MYCMUX_LAUNCH_EFFORT" ] && __MYCMUX_HANDOFF_CMD+=(--reasoning-effort "$__MYCMUX_LAUNCH_EFFORT")
      ;;
    omp|omp.exe)
      [ -n "$__MYCMUX_LAUNCH_MODEL" ] && __MYCMUX_HANDOFF_CMD+=(--model "$__MYCMUX_LAUNCH_MODEL")
      [ -n "$__MYCMUX_LAUNCH_EFFORT" ] && __MYCMUX_HANDOFF_CMD+=(--thinking "$__MYCMUX_LAUNCH_EFFORT")
      ;;
  esac
  __MYCMUX_HANDOFF_CMD+=("$@")
}

# Grok shows recent sessions at startup. --continue would open the newest one.
__launch_grok_picker() {
  __MYCMUX_PENDING_LAUNCH_KIND=grok-picker
  __handoff_with_launch_spec grok --no-alt-screen --permission-mode auto
  "${__MYCMUX_HANDOFF_CMD[@]}"
  unset __MYCMUX_PENDING_LAUNCH_KIND
}

__read_launch_spec_from_env

cmd=""

# Consume launch-only state before any helper, CLI, or early return can inherit it.
__handoff_kind="${MYCMUX_HANDOFF:-}"
__handoff_file="${MYCMUX_HANDOFF_PROMPT_FILE:-}"
__handoff_from="${MYCMUX_HANDOFF_FROM:-}"
__handoff_from_session="${MYCMUX_HANDOFF_FROM_SESSION:-}"
__handoff_launch_kind="${MYCMUX_HANDOFF_LAUNCH_KIND:-}"
__handoff_prompt_text="${MYCMUX_HANDOFF_PROMPT_TEXT:-}"
unset MYCMUX_HANDOFF MYCMUX_HANDOFF_PROMPT_FILE MYCMUX_HANDOFF_FROM MYCMUX_HANDOFF_FROM_SESSION MYCMUX_HANDOFF_LAUNCH_KIND MYCMUX_HANDOFF_PROMPT_TEXT

if [ -n "$__handoff_kind" ]; then
  if [ -n "$__handoff_prompt_text" ] && [ -z "$__handoff_file" ]; then
    # A declared tab carries its prompt as text; every CLI here reads it from a file.
    __handoff_dir="${MYCMUX_RUNTIME_DIR:-$HOME/.mycmux}/agent-prompts"
    mkdir -p "$__handoff_dir"
    __handoff_file="$__handoff_dir/declared-$(__make_uuid).md"
    printf '%s' "$__handoff_prompt_text" > "$__handoff_file"
    # A native CLI does not understand the /c/... spelling inside a sentence.
    if command -v cygpath >/dev/null 2>&1; then __handoff_file="$(cygpath -m "$__handoff_file")"; fi
  fi
  # A first prompt is not a handoff, so only a handoff says it is one.
  if [ "$__handoff_launch_kind" = "new" ]; then
    __MYCMUX_PENDING_LAUNCH_KIND=new
    __bootstrap="Read '${__handoff_file}' and follow the instructions in it."
  else
    __MYCMUX_PENDING_LAUNCH_KIND=handoff
    __bootstrap="Handoff from previous session. Read '${__handoff_file}' and continue from where it left off."
  fi
  # A handoff pane starts a brand new agent session; it must get its own id the
  # same way the normal launch path does. Writing the *source* pane id here (the
  # old "<kind>-handoff:<pane>" mapping) left the pane with no real session id,
  # so restore fell back to `--continue` and adopted another tab's conversation
  # in the same cwd.
  case "$__handoff_kind" in
    cursor)
      if [ "$__handoff_launch_kind" != new ] || [ -z "$__handoff_file" ] || [[ "$__handoff_file" == *[$'&|<>^%"`\r\n']* ]]; then
        printf '%s\n' 'Cursor: unsupported instruction file path.'
      else
        __cursor_args=()
        [ -n "$__MYCMUX_LAUNCH_MODEL" ] && __cursor_args+=(--model "$__MYCMUX_LAUNCH_MODEL")
        __mycmux_cursor "${__cursor_args[@]}" -- "Read the UTF-8 instruction file at $__handoff_file and follow its instructions."
      fi
      ;;

    claude)
      __handoff_project_dir="$(__get_claude_project_dir)"
      __handoff_sid="$(__stable_new_session_id "$__handoff_project_dir")"
      if [ -n "$__handoff_sid" ]; then
        __mycmux_record_claude_launch "$__handoff_sid" || { return 0 2>/dev/null || exit 0; }
        __write_session_mapping "$MYCMUX_PANE_SESSION_ID" "claude" "$__handoff_sid"
        __handoff_with_launch_spec claude --session-id "$__handoff_sid" --allow-dangerously-skip-permissions --permission-mode auto "$__bootstrap"
        "${__MYCMUX_HANDOFF_CMD[@]}"
      elif [ -z "${__MYCMUX_PROFILE:-}" ]; then
        __track_claude_session "$MYCMUX_PANE_SESSION_ID" &
        __handoff_with_launch_spec claude --allow-dangerously-skip-permissions --permission-mode auto "$__bootstrap"
        "${__MYCMUX_HANDOFF_CMD[@]}"
      fi
      ;;
    codex)
      # codex has no --session-id flag, so the real id can only be learned after
      # the fact from the rollout log it writes.
      __track_codex_session "$MYCMUX_PANE_SESSION_ID" &
      __handoff_with_launch_spec codex --no-alt-screen "$__bootstrap"
      "${__MYCMUX_HANDOFF_CMD[@]}"
      ;;
    grok)
      __handoff_sid="$(__grok_new_session_id)"
      if [ -n "$__handoff_sid" ]; then
        __write_session_mapping "$MYCMUX_PANE_SESSION_ID" "grok" "$__handoff_sid"
        __handoff_with_launch_spec grok --no-alt-screen --session-id "$__handoff_sid" --permission-mode auto "$__bootstrap"
        "${__MYCMUX_HANDOFF_CMD[@]}"
      else
        __handoff_with_launch_spec grok --no-alt-screen --permission-mode auto "$__bootstrap"
        "${__MYCMUX_HANDOFF_CMD[@]}"
      fi
      ;;
    claude-codex)
      __track_claude_codex_session "$MYCMUX_PANE_SESSION_ID" &
      __handoff_with_launch_spec claude-codex "$__bootstrap"
      "${__MYCMUX_HANDOFF_CMD[@]}"
      ;;
    agy)
      # agy keeps no conversation id, so there is nothing to map.
      __handoff_with_launch_spec agy -i "$__bootstrap"
      NO_COLOR=1 "${__MYCMUX_HANDOFF_CMD[@]}"
      ;;
  esac
  unset __MYCMUX_PENDING_LAUNCH_KIND
  return 0 2>/dev/null || exit 0
fi

if [ -n "${MYCMUX_CODEX_RESTORE_REASON:-}" ]; then
  if { [ -z "${MYCMUX_RESUME:-}" ] || [ "$MYCMUX_RESUME" = codex ]; } &&
     { [ -z "${MYCMUX_LAUNCH_TARGET:-}" ] || [ "$MYCMUX_LAUNCH_TARGET" = codex ]; }; then
  __mycmux_restore_codex
  return 0 2>/dev/null || exit 0
  fi
fi

if [[ "${MYCMUX_SESSION_ID:-}" =~ ^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$ ]] &&
   [ "${MYCMUX_LAUNCH_TARGET:-}" != shell ]; then
  if [ "${MYCMUX_LAUNCH_TARGET:-}" = claude-resume ] && [ -z "${MYCMUX_RESUME:-}" ]; then
    MYCMUX_RESUME=claude
  fi
fi

if [ -n "$MYCMUX_RESUME" ]; then
  __list_resume=0
  if [ "${MYCMUX_LAUNCH_KIND:-}" = list-resume ] && [ "$MYCMUX_RESUME" != codex ]; then
    unset MYCMUX_LAUNCH_KIND
    if [ -z "$MYCMUX_SESSION_ID" ]; then
      printf '%s\n' '  この会話の記録が見つかりません。一覧を更新してください。'
      unset __list_resume
      return 0 2>/dev/null || exit 0
    fi
    __list_resume=1
  fi
  __MYCMUX_PENDING_LAUNCH_KIND=resume
  case "$MYCMUX_RESUME" in
    claude-codex*)
      if [ -n "$MYCMUX_SESSION_ID" ]; then
        __write_session_mapping "$MYCMUX_PANE_SESSION_ID" "claude-codex" "$MYCMUX_SESSION_ID"
        # Like claude, resume from the folder the conversation started in.
        if ! __prepare_claude_resume "$MYCMUX_SESSION_ID" claude-codex && [ "$__list_resume" = 1 ]; then
          printf '%s\n' '  この会話の記録が見つかりません。一覧を更新してください。'
          unset __MYCMUX_PENDING_LAUNCH_KIND __list_resume
          return 0 2>/dev/null || exit 0
        fi
        __backend="$(__mycmux_claude_codex_saved_backend "$MYCMUX_SESSION_ID")"
        eval "$(__add_launch_spec_to_cmd "claude-codex${__backend:+ --backend $__backend} --resume $MYCMUX_SESSION_ID")"
      else
        __MYCMUX_PENDING_LAUNCH_KIND=new
        __track_claude_codex_session "$MYCMUX_PANE_SESSION_ID" &
        echo "  前の会話を開けませんでした。新しい会話を始めます。"
        eval "$(__add_launch_spec_to_cmd "claude-codex")"
      fi
      ;;
    claude*)
      if [ -n "$MYCMUX_SESSION_ID" ] && __prepare_claude_resume "$MYCMUX_SESSION_ID"; then
        __trust_claude_cwd
        __write_session_mapping "$MYCMUX_PANE_SESSION_ID" "claude" "$MYCMUX_SESSION_ID"
        eval "$(__add_launch_spec_to_cmd "claude --allow-dangerously-skip-permissions --permission-mode auto --resume $MYCMUX_SESSION_ID")"
      elif [ "$__list_resume" = 1 ]; then
        printf '%s\n' '  この会話の記録が見つかりません。一覧を更新してください。'
        unset __MYCMUX_PENDING_LAUNCH_KIND
      else
        __MYCMUX_PENDING_LAUNCH_KIND=new
        __trust_claude_cwd
        echo "  前の会話を開けませんでした。新しい会話を始めます。"
        if __sid="$(__stable_new_session_id "$(__get_claude_project_dir)" 1)" && __mycmux_record_claude_launch "$__sid" resume-fallback; then
          __write_session_mapping "$MYCMUX_PANE_SESSION_ID" "claude" "$__sid"
          eval "$(__add_launch_spec_to_cmd "claude --allow-dangerously-skip-permissions --permission-mode auto --session-id $__sid")"
        fi
      fi
      ;;
    codex*)
      __mycmux_restore_codex
      ;;
    grok*)
      if [ -n "$MYCMUX_SESSION_ID" ]; then
        __write_session_mapping "$MYCMUX_PANE_SESSION_ID" "grok" "$MYCMUX_SESSION_ID"
        __handoff_with_launch_spec grok --no-alt-screen --permission-mode auto --resume "$MYCMUX_SESSION_ID"
        "${__MYCMUX_HANDOFF_CMD[@]}"
      else
        __launch_grok_picker
      fi
      ;;
  esac
  unset __list_resume
  return 0 2>/dev/null || exit 0
fi

# Web ペインはターミナルで動くコマンドではないので eval できない。ソケット経由で
# mycmux 本体に「Web ペインを開いて」と頼む。--replace-anchor を使うのは、他の項目が
# シェルをそのプログラムに置き換えるのと同じで、このペイン自体がそのサービスのペインに
# なるため (spawn は --split なしだと pane.spawn_tab に落ち、web を扱えない)。
# メニューからも MYCMUX_LAUNCH_TARGET からも同じ経路を通す。
__open_web_tab() {
  local preset="$1"
  local cli="$HOME/cmux-for-linux-dev-master/scripts/mycmux_agent_cli.py"
  local web_out="" web_rc=0 python
  if [ ! -f "$cli" ]; then
    printf '  Web タブを開くためのファイルが見つかりません。
    %s

' "$cli"
    return 1
  fi
  python="$(__mycmux_python)" || return 1
  web_out=$(PYTHONIOENCODING=utf-8 "$python" "$cli" web-open --preset "$preset" --replace-anchor 2>&1)
  web_rc=$?
  # 失敗を握りつぶすと「押しても何も起きない」に見える。理由は必ず出す。
  if [ "$web_rc" -ne 0 ]; then
    printf '  Web タブを開けませんでした（終了コード %s）。
' "$web_rc"
    printf '    %s
' "$web_out"
    printf '
'
  fi
  return $web_rc
}

# 疑似コマンド __web_<preset>__ から preset id を取り出して開く。
__open_web_tab_from_pseudo_command() {
  local preset="$1"
  preset="${preset#__web_}"
  preset="${preset%__}"
  __open_web_tab "$preset"
}


__open_grokbot_app() {
  local opened=0
  case "$__MYCMUX_PLATFORM" in
    macos)
      open -a "Grok Bot" >/dev/null 2>&1 && opened=1
      ;;
    linux)
      xdg-open grokbot:// >/dev/null 2>&1 && opened=1
      ;;
    windows)
      local exe="${LOCALAPPDATA//\\//}/Programs/Grok Bot/Grok Bot.exe"
      # MSYS must not turn cmd/reg switches or the URI into filesystem paths.
      if MSYS_NO_PATHCONV=1 reg.exe query 'HKCU\Software\Classes\grokbot' /v 'URL Protocol' >/dev/null 2>&1; then
        MSYS_NO_PATHCONV=1 cmd.exe /c start "" grokbot:// >/dev/null 2>&1 && opened=1
      elif [ -n "${LOCALAPPDATA:-}" ] && [ -f "$exe" ]; then
        MSYS_NO_PATHCONV=1 cmd.exe /c start "" "$exe" grokbot:// >/dev/null 2>&1 && opened=1
      fi
      ;;
  esac
  if [ "$opened" -eq 1 ]; then
    printf '%s\n' 'Grok Bot のウィンドウを開きました。そちらで会話を続けてください。'
  else
    printf '%s\n' 'Grok Bot を開けませんでした。まだインストールしていない場合は https://x.ai/bot から入手できます。'
  fi
  return 0
}

# --- 起動スペックの選択肢 -----------------------------------------------------
# src/lib/agentCatalog.ts の AGENT_CATALOG と同じ内容。ズレは
# tests/test_launcher_catalog_contract.py が機械検出する (GUI 側を台帳化したのは
# そもそもこの2重管理がズレていたため)。1行 = "表示名|値"。
__spec_models_for() {
  case "$1" in
    claude)
      printf '%s\n' "Fable (flagship)|fable" "Opus|opus" "Sonnet|sonnet" "Haiku|haiku" ;;
    # claude-codex's GUI chips (claude_codex_models.rs) and launcher.ps1's menu
    # read its installed models.json; this menu keeps the GPT tiers, and its
    # type-in row reaches any other id. It serves macOS, where neither Mac has
    # claude-codex (2026-09-18), and a Windows pane whose shell is Git Bash.
    # Codex CLI 0.177.1 models_cache.json (visibility=list), verified 2026-12-12.
    # 0.172.0 does not list gpt-6.3-astra and the ChatGPT backend refuses it there.
    # gpt-5.6-sol/terra are hidden there now; they stay so saved choices keep a row.
    codex|claude-codex)
      printf '%s\n' \
        "Astra (6.3)|gpt-6.3-astra" \
        "Sol (6.2)|gpt-6.2-sol" \
        "Astra (6.2)|gpt-6.2-astra" \
        "Terra (6.1)|gpt-6.1-terra" \
        "Sol (6.1)|gpt-6.1-sol" \
        "Astra (6 flagship)|gpt-6-astra" \
        "Sol (6)|gpt-6-sol" \
        "Luna (6 light)|gpt-6-luna" \
        "Sol (5.6)|gpt-5.6-sol" \
        "Terra (5.6)|gpt-5.6-terra" \
        "Luna (5.6)|gpt-5.6-luna" ;;
    # agy 1.6.3: agy models, verified 2026-12-23.
    agy)
      printf '%s\n' \
        "Gemini 4 Neon (High)|gemini-4-neon-high" \
        "Gemini 4 Neon (XHigh)|gemini-4-neon-xhigh" \
        "Gemini 4 Neon (Medium)|gemini-4-neon-medium" \
        "Gemini 4 Neon (Low)|gemini-4-neon-low" \
        "Gemini 4 Carbon (Medium)|gemini-4-carbon-medium" \
        "Gemini 4 Carbon (High)|gemini-4-carbon-high" \
        "Gemini 4 Carbon (Low)|gemini-4-carbon-low" \
        "Gemini Helium (High)|gemini-helium-high" \
        "Gemini Helium (XHigh)|gemini-helium-xhigh" \
        "Gemini Helium (Medium)|gemini-helium-medium" \
        "Gemini Helium (Low)|gemini-helium-low" \
        "Gemini 4 Hydrogen (High)|gemini-4-hydrogen-high" \
        "Gemini 4 Hydrogen (XHigh)|gemini-4-hydrogen-xhigh" \
        "Gemini 4 Hydrogen (Medium)|gemini-4-hydrogen-medium" \
        "Gemini 4 Hydrogen (Low)|gemini-4-hydrogen-low" \
        "Orchestrator (Neon)|gemini-pro-orchestrator-neon" \
        "Orchestrator (Carbon)|gemini-pro-orchestrator" \
        "Claude Opus 5.5 (Low)|claude-opus-5-5-low" \
        "Claude Opus 5.5 (Medium)|claude-opus-5-5-medium" \
        "Claude Opus 5.5 (High)|claude-opus-5-5-high" \
        "Claude Sonnet 5.5 (Low)|claude-sonnet-5-5-low" \
        "Claude Sonnet 5.5 (Medium)|claude-sonnet-5-5-medium" \
        "Claude Sonnet 5.5 (High)|claude-sonnet-5-5-high" ;;
    # Grok Build 1.0.77: ~/.grok/models_cache.json, verified 2026-11-12.
    grok)
      printf '%s\n' \
        "Grok 4.7|grok-4.7" \
        "Grok 4.7 Fast|grok-4.7-build-fast" \
        "Grok 4.6|grok-4.6" \
        "Grok 4.5|grok-4.5" ;;
    # omp 18.2.11: omp models openai-codex --no-extensions, verified 2026-11-18.
    omp)
      printf '%s\n' \
        "Luna (5.6)|openai-codex/gpt-5.6-luna" \
        "Sol (5.6)|openai-codex/gpt-5.6-sol" \
        "Terra (5.6)|openai-codex/gpt-5.6-terra" \
        "Astra (6 flagship)|openai-codex/gpt-6-astra" \
        "Luna (6 light)|openai-codex/gpt-6-luna" \
        "Sol (6)|openai-codex/gpt-6-sol" ;;
    # cursor-agent 2026.10.19-6bbf2c4: cursor-agent models, verified 2026-11-18.
    cursor)
      printf '%s\n' \
        "Auto|auto" \
        "Composer 2.5|composer-2.5" \
        "Composer 2.5 Fast|composer-2.5-fast" \
        "Claude Fable 5.2 1M High (NO ZDR)|claude-fable-5-2-high" \
        "Claude Fable 5.2 1M Max (NO ZDR)|claude-fable-5-2-max" \
        "Claude Opus 5.5 1M High|claude-opus-5-5-high" \
        "Claude Opus 5.5 1M Max|claude-opus-5-5-max" \
        "Claude Sonnet 5.5 High|claude-sonnet-5-5-high" \
        "Claude Sonnet 5.5 Max|claude-sonnet-5-5-max" \
        "Claude Haiku 5.5 High No Thinking|claude-haiku-5-5-high" \
        "Claude Haiku 5.5 Max No Thinking|claude-haiku-5-5-max" \
        "GPT-5.6 Sol 1M High|gpt-5.6-sol-high" \
        "GPT-5.6 Sol 1M Extra High|gpt-5.6-sol-xhigh" \
        "GPT-5.6 Terra 1M High|gpt-5.6-terra-high" \
        "GPT-5.6 Terra 1M Max|gpt-5.6-terra-max" \
        "GPT-5.6 Luna 1M High|gpt-5.6-luna-high" \
        "Grok 4.7 Low|grok-4.7-low" \
        "Grok 4.7 Medium|grok-4.7-medium" \
        "Grok 4.7 High|grok-4.7-high" \
        "Grok 4.7 Extra High|grok-4.7-xhigh" \
        "Gemini 4 Carbon High|gemini-4-carbon-high" \
        "Gemini 4 Argon High|gemini-4-argon-high" \
        "Gemini 4 Hydrogen High|gemini-4-hydrogen-high" \
        "Gemini 4 Hydrogen Extra High|gemini-4-hydrogen-xhigh" \
        "Gemini 3.1 Pro|gemini-3.1-pro" ;;
    # The fcc backend's open models depend on the account; keep its type-in path.
    claude-codex-open) : ;;
  esac
  return 0
}

__spec_efforts_for() {
  case "$1" in
    claude|claude-codex|claude-codex-open) printf '%s\n' low medium high xhigh max ;;
    codex)
      case "${2:-}" in
        gpt-6-luna|gpt-5.6-luna) printf '%s\n' low medium high xhigh max ;;
        # Codex CLI 0.177.1 offers "persistent" only here; verified 2026-12-12.
        gpt-6.3-astra) printf '%s\n' low medium high xhigh max ultra persistent ;;
        *) printf '%s\n' low medium high xhigh max ultra ;;
      esac ;;
    # Grok Build 1.0.77 models_cache.json, verified 2026-11-12.
    grok)
      case "${2:-}" in
        grok-4.5) printf '%s\n' low medium high ;;
        *) printf '%s\n' low medium high xhigh ;;
      esac ;;
    # Menu effort levels from agy 1.5.27 --help, verified 2026-12-09.
    # An id that ends in its effort leaves nothing to choose.
    agy)
      case "${2:-}" in
        *-low|*-medium|*-high|*-xhigh|*-max) ;;
        *) printf '%s\n' low medium high xhigh max ;;
      esac ;;
    omp) printf '%s\n' low medium high xhigh max ;;
  esac
  return 0
}

__spec_has_target() {
  case "$1" in
    claude|codex|claude-codex|claude-codex-open|grok|agy|hermes|omp|cursor) return 0 ;;
  esac
  return 1
}

# 1画面の選択メニュー。先頭は必ず「(default)」= フラグを付けない。
# 呼び出し前に __SPEC_LABELS / __SPEC_VALUES を組んでおく。
# 結果は __SPEC_RESULT、Esc / ← / q なら 1 を返す。
__spec_menu() {
  local title="$1" note="${2:-}"
  local total=${#__SPEC_LABELS[@]}
  local sel=0 i num marker line
  local visible_rows=12 first end
  __open_menu_fd
  while true; do
    printf "\033[H\033[2J" >&$__CMUX_MENU_FD
    echo "" >&$__CMUX_MENU_FD
    echo "  $title" >&$__CMUX_MENU_FD
    [ -n "$note" ] && echo "  $note" >&$__CMUX_MENU_FD
    echo "" >&$__CMUX_MENU_FD
    first=$((sel >= visible_rows ? sel - visible_rows + 1 : 0))
    end=$((first + visible_rows < total ? first + visible_rows : total))
    for ((i = first; i < end; i++)); do
      if [ "${__SPEC_VALUES[$i]}" = "__type__" ]; then num=0; elif [ "$i" -lt 9 ]; then num=$((i + 1)); else num="-"; fi
      if [ "$i" -eq "$sel" ]; then marker=">"; else marker=" "; fi
      line="${marker} ${num}. ${__SPEC_LABELS[$i]}"
      if [ -n "${__SPEC_VALUES[$i]}" ] && [ "${__SPEC_VALUES[$i]}" != "__type__" ] \
        && [ "${__SPEC_LABELS[$i]}" != "${__SPEC_VALUES[$i]}" ]; then
        line="${line}  (${__SPEC_VALUES[$i]})"
      fi
      echo "$line" >&$__CMUX_MENU_FD
    done
    echo "" >&$__CMUX_MENU_FD
    echo "  ^v: move   Enter/1-9: select   0: type in   Esc: back" >&$__CMUX_MENU_FD

    __read_menu_event
    case "$__MENU_EVENT" in
      eof|quit|esc) return 1 ;;
      up) ((sel--)); [ $sel -lt 0 ] && sel=$((total - 1)); continue ;;
      down) ((sel++)); [ $sel -ge $total ] && sel=0; continue ;;
      digit)
        if [ "$__MENU_DIGIT" -eq 0 ]; then
          sel=$((total - 1))
        else
          i=$((__MENU_DIGIT - 1))
          [ "$i" -lt 0 ] || [ "$i" -ge "$total" ] && continue
          sel=$i
        fi
        ;;
      enter|right) ;;
      *) continue ;;
    esac

    if [ "${__SPEC_VALUES[$sel]}" = "__type__" ]; then
      printf "\033[H\033[2J" >&$__CMUX_MENU_FD
      echo "" >&$__CMUX_MENU_FD
      echo "  $title" >&$__CMUX_MENU_FD
      echo "" >&$__CMUX_MENU_FD
      printf "  > " >&$__CMUX_MENU_FD
      local typed="" trimmed=""
      IFS= read -ru "$__CMUX_MENU_FD" typed
      # 何も打たずに Enter は「既定でよい」と読む (launcher.ps1 と同じ扱い)
      trimmed="$(printf '%s' "$typed" | tr -d '[:space:]')"
      if [ -z "$trimmed" ]; then
        __SPEC_RESULT=""
        return 0
      fi
      __SPEC_RESULT="$(__launch_spec_value "$typed")"
      if [ -z "$__SPEC_RESULT" ]; then
        echo "" >&$__CMUX_MENU_FD
        echo "  使えません。半角英数字と . _ / - のみ、先頭は英数字、128字まで" >&$__CMUX_MENU_FD
        sleep 1.2
        continue
      fi
      return 0
    fi
    local value="${__SPEC_VALUES[$sel]}"
    __SPEC_RESULT="$(__launch_spec_value "$value")"
    if [ -n "$value" ] && [ -z "$__SPEC_RESULT" ]; then return 1; fi
    return 0
  done
}

# 1項目ぶんの model → effort を順に選ぶ。0 = 起動へ / 1 = メニューへ戻る。
__launch_spec_menu() {
  local target="$1" label="$2"
  __spec_has_target "$target" || return 1

  local entry
  __SPEC_LABELS=("(default)"); __SPEC_VALUES=("")
  while IFS= read -r entry; do
    [ -z "$entry" ] && continue
    __SPEC_LABELS+=("${entry%%|*}")
    __SPEC_VALUES+=("${entry#*|}")
  done < <(__spec_models_for "$target")
  __SPEC_LABELS+=("入力する..."); __SPEC_VALUES+=("__type__")
  __spec_menu "$label - model" || return 1
  local model="$__SPEC_RESULT"

  local note="model: (default)"
  [ -n "$model" ] && note="model: $model"
  __SPEC_LABELS=("(default)"); __SPEC_VALUES=("")
  while IFS= read -r entry; do
    [ -z "$entry" ] && continue
    __SPEC_LABELS+=("$entry")
    __SPEC_VALUES+=("$entry")
  done < <(__spec_efforts_for "$target" "$model")
  __SPEC_LABELS+=("入力する..."); __SPEC_VALUES+=("__type__")
  __spec_menu "$label - effort" "$note" || return 1

  __MYCMUX_LAUNCH_MODEL="$model"
  __MYCMUX_LAUNCH_EFFORT="$__SPEC_RESULT"
  return 0
}

if [ -n "$__MYCMUX_TERMINAL_COMMAND" ] && [ "${MYCMUX_LAUNCH_TARGET:-}" != shell ]; then
  unset __MYCMUX_TERMINAL_COMMAND MYCMUX_LAUNCH_TARGET
  printf '%s\n' 'Terminal command requires the shell target.' >&2
  return 0 2>/dev/null || exit 0
fi

if [ -n "$MYCMUX_LAUNCH_TARGET" ]; then
  case "$MYCMUX_LAUNCH_TARGET" in
    claude)
      cmd="claude --allow-dangerously-skip-permissions --permission-mode auto"
      ;;
    hermes)
      cmd="$HOME/AppData/Local/hermes/bin/hermes.exe"
      ;;
    cursor)
      cmd="cursor-agent"
      ;;
    omp)
      cmd="$__MYCMUX_OMP_COMMAND --allow-home"
      ;;
    claude-resume)
      cmd="claude --allow-dangerously-skip-permissions --permission-mode auto --resume"
      ;;
    codex)
      cmd="codex --no-alt-screen"
      ;;
    codex-resume)
      cmd="codex resume --no-alt-screen"
      ;;
    grok)
      cmd="grok --no-alt-screen --permission-mode auto"
      ;;
    grok-resume)
      cmd="__grok_picker__"
      ;;
    claude-codex)
      cmd="claude-codex --backend gpt"
      ;;
    claude-codex-resume)
      cmd="claude-codex --resume"
      ;;
    claude-codex-open|fcc|fcc-claude)
      cmd="claude-codex --backend fcc"
      ;;
    custom)
      cmd="__custom__"
      ;;
    chatgpt|web-chatgpt)
      cmd="__web_chatgpt__"
      ;;
    web-gemini|gemini-web)
      cmd="__web_gemini__"
      ;;
    web-grok|grok-web)
      cmd="__web_grok__"
      ;;
    web-claude|claude-web|claude-ai)
      cmd="__web_claude__"
      ;;
    web-dots)
      cmd="__web_dots__"
      ;;
    app-grokbot)
      cmd="__app_grokbot__"
      ;;
    web-browser)
      cmd="__web_browser__"
      ;;
    web-notebooklm|notebooklm)
      cmd="__web_notebooklm__"
      ;;
    gemini|agy|antigravity)
      # Gemini CLI was sunset for individual accounts on 2026-06-18; agy (Antigravity CLI) replaces it
      cmd="agy"
      ;;
    agy-resume)
      cmd="agy --continue"
      ;;
    aider)
      cmd="aider"
      ;;
    shell)
      __mycmux_terminal_shell
      return 0 2>/dev/null || exit 0
      ;;
    *)
      unset __MYCMUX_TERMINAL_COMMAND MYCMUX_LAUNCH_TARGET
      printf '%s\n' 'Invalid launcher target.' >&2
      return 0 2>/dev/null || exit 0
      ;;
  esac
fi

# ディレクトリ選択。候補は ~/.mycmux/launch-roots.txt (name|path 形式)。
# 表示名が「案件:」で始まる行は案件セクション、それ以外は開発セクションに出る (Rust の
# 取り込み側 launcher_dirs/import.rs と同じ判定。「案件」だけで始まる開発行は開発に残る)。
# 選択で cd してメインメニューに戻る。以降の起動はそのディレクトリで行われるため、
# Claude Code はそのリポジトリの CLAUDE.md / プロジェクト履歴を持つセッションになる。
#
# 操作は上下キー + Enter で完結させる。→ でも決定、← でも復帰。ホイールは当てにしない
# (mycmux の wheel→PTY 合成は alternate screen のときだけ通るので、通常バッファに描く
#  このメニューには届かない。届くのはスクロールバック操作だけ)。
__LAUNCH_RUNTIME_DIR="${MYCMUX_RUNTIME_DIR:-$HOME/.mycmux}"
__ROOTS_FILE="$__LAUNCH_RUNTIME_DIR/launch-roots.txt"
__DIR_MRU_FILE="$__LAUNCH_RUNTIME_DIR/launch-dirs-mru.txt"

# 選んだ行き先を最近使った順で8件保持する (トップ画面の「最近使った」に出す)。
__record_dir_mru() {
  local target="$1"
  [ -z "$target" ] && return
  local tmp="${__DIR_MRU_FILE}.tmp.$$"
  mkdir -p "$(dirname "$__DIR_MRU_FILE")" 2>/dev/null
  # 初回や全行除外で grep が 1 を返してもブロック全体を失敗にしないこと (mv が飛ぶ)
  {
    echo "$target"
    if [ -f "$__DIR_MRU_FILE" ]; then
      grep -vxF -- "$target" "$__DIR_MRU_FILE" 2>/dev/null | head -7
    fi
    true
  } > "$tmp" 2>/dev/null
  if [ -s "$tmp" ]; then mv -f "$tmp" "$__DIR_MRU_FILE" 2>/dev/null; else rm -f "$tmp" 2>/dev/null; fi
  return 0
}

# 比較用の正規化 (/c/Users/... と C:/Users/... を同一視する)。
# 候補件数ぶん呼ぶので、結果は変数で返す版を本体にする ($() のサブシェルを避ける)。
__norm_path_into() {
  local p="${1//\\//}"
  p="${p%/}"
  if [[ "$p" =~ ^/([a-zA-Z])/(.*)$ ]]; then
    p="${BASH_REMATCH[1]}:/${BASH_REMATCH[2]}"
  fi
  __mycmux_lower_ascii_into "$p"
  __NORM_RESULT="$__MYCMUX_LOWER_RESULT"
}

__norm_path() {
  __norm_path_into "$1"
  echo "$__NORM_RESULT"
}

# Load configured display roots once, including for subshell-based callers.
__SHORT_ROOTS=()
__SHORT_ROOTS_LOADED=0
__load_short_roots() {
  [ "${__SHORT_ROOTS_LOADED:-0}" = 1 ] && return 0
  __SHORT_ROOTS_LOADED=1
  __SHORT_ROOTS=()
  [ -f "$__ROOTS_FILE" ] || return 0
  local line root
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in
      '# short-root:'*)
        root="${line#\# short-root:}"
        root="${root#"${root%%[![:space:]]*}"}"
        root="${root%"${root##*[![:space:]]}"}"
        root="${root//\\//}"
        [ -n "$root" ] && __SHORT_ROOTS+=("$root")
        ;;
    esac
  done < "$__ROOTS_FILE"
  return 0
}
__load_short_roots

# Configured roots shorten first; the existing home fallback stays available.
__short_path_into() {
  local p="${1//\\//}" root
  __load_short_roots
  for root in "${__SHORT_ROOTS[@]}"; do
    root="${root%/}"
    case "$p" in
      "$root"/*) __SHORT_RESULT=$'\342\200\246'"/${p#"$root"/}"; return ;;
    esac
  done
  case "$p" in
    "$HOME") __SHORT_RESULT="~"; return ;;
    "$HOME"/*) __SHORT_RESULT="~${p#$HOME}"; return ;;
  esac
  __SHORT_RESULT="$p"
}

__short_path() {
  __short_path_into "$1"
  echo "$__SHORT_RESULT"
}

# ピッカー用の1入力イベント。メインメニューの __read_menu_event と違い、印字可能文字を
# そのまま返す (絞り込み検索に使う)。
# 結果: __PICK_EVENT = eof/up/down/pgup/pgdn/home/end/enter/esc/bs/char
#       __PICK_CHAR (char時)
__read_pick_event() {
  __PICK_EVENT=none; __PICK_CHAR=""
  local key k2 k3 k4
  if ! IFS= read -rsn1 -u "$__CMUX_MENU_FD" key; then
    __PICK_EVENT=eof; return
  fi
  case "$key" in
    $'\x1b')
      if ! __mycmux_read_key_with_timeout k2 0.1; then
        __PICK_EVENT=esc; return
      fi
      case "$k2" in
        '['|'O') ;;
        *) __PICK_EVENT=esc; return ;;
      esac
      __mycmux_read_key_with_timeout k3 0.1 || { __PICK_EVENT=esc; return; }
      case "$k3" in
        A) __PICK_EVENT=up ;;
        B) __PICK_EVENT=down ;;
        C) __PICK_EVENT=enter ;;
        D) __PICK_EVENT=esc ;;
        H) __PICK_EVENT=home ;;
        F) __PICK_EVENT=end ;;
        5) __mycmux_read_key_with_timeout k4 0.1; __PICK_EVENT=pgup ;;
        6) __mycmux_read_key_with_timeout k4 0.1; __PICK_EVENT=pgdn ;;
      esac
      ;;
    '') __PICK_EVENT=enter ;;
    $'\x7f'|$'\b') __PICK_EVENT=bs ;;
    *) __PICK_EVENT=char; __PICK_CHAR="$key" ;;
  esac
}

# 共通ピッカー。__PICK_LABELS[] / __PICK_PATHS[] を並べて上下キー + Enter で1件選ばせる。
# 画面高さに合わせてページ送りするので、候補が何件あっても1画面は溢れない。
# / を押すと絞り込みモードに入り、以降の文字入力でリアルタイムに絞られる (Esc で解除)。
# 絞り込み中でなければ 1〜9 の数字でも即選択できる。
# 引数: $1=タイトル $2=フッタの補足 (省略可)
# 出力: __PICK_INDEX (__PICK_LABELS 上の 0-based 位置)。戻り値 1 = キャンセル
__pick_list() {
  local p_title="$1" p_note="${2:-}"
  local p_total=${#__PICK_LABELS[@]}
  [ "$p_total" -eq 0 ] && return 1
  __open_menu_fd
  local p_sel=0 p_top=0 p_query="" p_searching=0
  local p_view=() p_cur
  p_cur="$(__norm_path "$(pwd)")"

  # 描画は 1 キー入力ごとに走るので、ループ内でサブシェルを起動しないこと。
  # 正規化・短縮・端末高さは起動時に一度だけ求めて配列と変数に持つ
  # (毎フレーム __norm_path/__short_path/tput を呼ぶと、候補行数ぶんプロセスが
  #  生成されて上下キーの追従が体感できるほど遅くなる)。
  local p_norms=() p_shorts=() p_rows p_lines
  local __p_i
  for __p_i in "${!__PICK_PATHS[@]}"; do
    if [ -n "${__PICK_PATHS[$__p_i]}" ]; then
      __norm_path_into "${__PICK_PATHS[$__p_i]}"
      __short_path_into "${__PICK_PATHS[$__p_i]}"
      p_norms+=("$__NORM_RESULT")
      p_shorts+=("$__SHORT_RESULT")
    else
      p_norms+=("")
      p_shorts+=("")
    fi
  done
  p_lines=$(tput lines 2>/dev/null || echo 24)
  p_rows=$((p_lines - 8)); [ $p_rows -lt 3 ] && p_rows=3

  __pick_rebuild() {
    local prev_idx=-1
    [ ${#p_view[@]} -gt 0 ] && [ $p_sel -lt ${#p_view[@]} ] && prev_idx=${p_view[$p_sel]}
    p_view=()
    local idx hay hay_lower query_lower=""
    if [ -n "$p_query" ]; then
      __mycmux_lower_ascii_into "$p_query"
      query_lower="$__MYCMUX_LOWER_RESULT"
    fi
    for idx in "${!__PICK_LABELS[@]}"; do
      if [ -z "$p_query" ]; then
        p_view+=("$idx")
        continue
      fi
      hay="${__PICK_LABELS[$idx]} ${__PICK_PATHS[$idx]}"
      __mycmux_lower_ascii_into "$hay"
      hay_lower="$__MYCMUX_LOWER_RESULT"
      if [[ "$hay_lower" == *"$query_lower"* ]]; then
        p_view+=("$idx")
      fi
    done
    # 絞り込み後もできるだけ同じ行を選んだままにする
    local n
    p_sel=0
    if [ $prev_idx -ge 0 ]; then
      for n in "${!p_view[@]}"; do
        [ "${p_view[$n]}" = "$prev_idx" ] && { p_sel=$n; break; }
      done
    fi
    p_top=0
  }

  # 1 キー入力ごとに走る。ここでサブシェル (コマンド置換) を使わないこと。
  __pick_draw() {
    local vcount=${#p_view[@]}
    local rows=$p_rows
    if [ $p_sel -lt $p_top ]; then p_top=$p_sel; fi
    if [ $p_sel -ge $((p_top + rows)) ]; then p_top=$((p_sel - rows + 1)); fi
    [ $p_top -lt 0 ] && p_top=0
    printf "\033[H\033[2J" >&$__CMUX_MENU_FD
    echo "" >&$__CMUX_MENU_FD
    echo "  ${p_title}" >&$__CMUX_MENU_FD
    if [ $p_searching -eq 1 ]; then
      echo "  絞り込み: ${p_query}_" >&$__CMUX_MENU_FD
    else
      echo "" >&$__CMUX_MENU_FD
    fi
    if [ $vcount -eq 0 ]; then
      echo "  (該当なし)" >&$__CMUX_MENU_FD
    fi
    local n idx mark here
    for (( n=p_top; n<p_top+rows && n<vcount; n++ )); do
      idx=${p_view[$n]}
      mark="   "
      [ $n -eq $p_sel ] && mark=" > "
      here=""
      if [ -n "${p_norms[$idx]}" ] && [ "${p_norms[$idx]}" = "$p_cur" ]; then
        here="  ← 今ここ"
      fi
      echo "${mark}${__PICK_LABELS[$idx]}${here}" >&$__CMUX_MENU_FD
    done
    echo "" >&$__CMUX_MENU_FD
    local pos="-"
    [ $vcount -gt 0 ] && pos="$((p_sel + 1))/${vcount}"
    if [ $p_searching -eq 1 ]; then
      echo "  ${pos}   ^v 移動   Enter 決定   BS 一文字消す   Esc 絞り込み解除" >&$__CMUX_MENU_FD
    else
      echo "  ${pos}   ^v 移動   Enter/→ 決定   / 絞り込み   Esc/← 戻る${p_note:+   $p_note}" >&$__CMUX_MENU_FD
    fi
    if [ $vcount -gt 0 ] && [ -n "${p_shorts[${p_view[$p_sel]}]}" ]; then
      echo "  → ${p_shorts[${p_view[$p_sel]}]}" >&$__CMUX_MENU_FD
    fi
  }

  __pick_rebuild
  __pick_draw
  while true; do
    __read_pick_event
    case "$__PICK_EVENT" in
      eof) return 1 ;;
      esc)
        if [ $p_searching -eq 1 ]; then
          p_searching=0; p_query=""; __pick_rebuild
        else
          return 1
        fi
        ;;
      up)
        [ ${#p_view[@]} -eq 0 ] && { __pick_draw; continue; }
        ((p_sel--)); [ $p_sel -lt 0 ] && p_sel=$(( ${#p_view[@]} - 1 ))
        ;;
      down)
        [ ${#p_view[@]} -eq 0 ] && { __pick_draw; continue; }
        ((p_sel++)); [ $p_sel -ge ${#p_view[@]} ] && p_sel=0
        ;;
      pgup) p_sel=$((p_sel - 10)); [ $p_sel -lt 0 ] && p_sel=0 ;;
      pgdn)
        p_sel=$((p_sel + 10))
        [ $p_sel -ge ${#p_view[@]} ] && p_sel=$(( ${#p_view[@]} - 1 ))
        [ $p_sel -lt 0 ] && p_sel=0
        ;;
      home) p_sel=0 ;;
      end) p_sel=$(( ${#p_view[@]} - 1 )); [ $p_sel -lt 0 ] && p_sel=0 ;;
      bs)
        if [ $p_searching -eq 1 ] && [ -n "$p_query" ]; then
          p_query="${p_query%?}"; __pick_rebuild
        fi
        ;;
      enter)
        [ ${#p_view[@]} -eq 0 ] && { __pick_draw; continue; }
        __PICK_INDEX=${p_view[$p_sel]}
        return 0
        ;;
      char)
        if [ $p_searching -eq 1 ]; then
          p_query="${p_query}${__PICK_CHAR}"; __pick_rebuild
        else
          case "$__PICK_CHAR" in
            /) p_searching=1 ;;
            q|Q) return 1 ;;
            k|K)
              [ ${#p_view[@]} -eq 0 ] && { __pick_draw; continue; }
              ((p_sel--)); [ $p_sel -lt 0 ] && p_sel=$(( ${#p_view[@]} - 1 ))
              ;;
            j|J)
              [ ${#p_view[@]} -eq 0 ] && { __pick_draw; continue; }
              ((p_sel++)); [ $p_sel -ge ${#p_view[@]} ] && p_sel=0
              ;;
            [1-9])
              local n=$((__PICK_CHAR - 1))
              if [ $n -lt ${#p_view[@]} ]; then
                __PICK_INDEX=${p_view[$n]}
                return 0
              fi
              ;;
          esac
        fi
        ;;
    esac
    __pick_draw
  done
}

# launch-roots.txt から1セクション分を __PICK_LABELS/__PICK_PATHS へ読み出す。
__load_roots_section() {
  local mode="$1" name path
  __PICK_LABELS=(); __PICK_PATHS=()
  [ -f "$__ROOTS_FILE" ] || return
  while IFS='|' read -r name path || [ -n "$name" ]; do
    name="${name%$'\r'}"
    path="${path%$'\r'}"
    case "$name" in ''|'#'*) continue ;; esac
    [ -z "$path" ] && continue
    case "$name" in
      '案件:'*)
        [ "$mode" = "anken" ] || continue
        name="${name#案件: }"; name="${name#案件:}"
        ;;
      *)
        [ "$mode" = "dev" ] || continue
        ;;
    esac
    __PICK_LABELS+=("$name"); __PICK_PATHS+=("$path")
  done < "$__ROOTS_FILE"
}

# 登録済み候補からの選択 (開発 / 案件 / 最近使った)。成功時 0 を返して cd 済み。
__select_launch_root() {
  local r_mode="${1:-dev}"
  local r_title
  case "$r_mode" in
    anken)
      __load_roots_section anken
      r_title="案件  (設定 → 起動メニューと再開で編集)"
      ;;
    mru)
      __PICK_LABELS=(); __PICK_PATHS=()
      if [ -f "$__DIR_MRU_FILE" ]; then
        local line
        while IFS= read -r line || [ -n "$line" ]; do
          line="${line%$'\r'}"
          [ -z "$line" ] && continue
          [ -d "$line" ] || continue
          __PICK_LABELS+=("$(__short_path "$line")"); __PICK_PATHS+=("$line")
        done < "$__DIR_MRU_FILE"
      fi
      r_title="最近使った"
      ;;
    *)
      __load_roots_section dev
      r_title="開発  (設定 → 起動メニューと再開で編集)"
      ;;
  esac
  if [ ${#__PICK_LABELS[@]} -eq 0 ]; then
    __PICK_LABELS=("(候補なし)"); __PICK_PATHS=("")
  fi
  __pick_list "Change directory — ${r_title}" || return 1
  local target="${__PICK_PATHS[$__PICK_INDEX]}"
  [ -z "$target" ] && return 1
  cd "$target" 2>/dev/null || return 1
  __record_dir_mru "$target"
  return 0
}

# 実フォルダを1階層ずつ辿る。候補ファイルに載っていない場所へも上下キーだけで行ける。
__browse_launch_dirs() {
  local cur
  cur="$(pwd)"
  while true; do
    local entry
    __PICK_LABELS=("✓ ここで決定") ; __PICK_PATHS=("$cur")
    if [ "$(dirname "$cur")" != "$cur" ]; then
      __PICK_LABELS+=("↑ 上のフォルダへ"); __PICK_PATHS+=("$(dirname "$cur")")
    fi
    while IFS= read -r entry; do
      [ -z "$entry" ] && continue
      __PICK_LABELS+=("${entry}/"); __PICK_PATHS+=("${cur%/}/$entry")
    done < <(cd "$cur" 2>/dev/null && ls -1 2>/dev/null | while IFS= read -r e; do [ -d "$e" ] && echo "$e"; done)
    __pick_list "フォルダを辿る — $(__short_path "$cur")" "フォルダ名で中へ" || return 1
    local target="${__PICK_PATHS[$__PICK_INDEX]}"
    if [ "$__PICK_INDEX" -eq 0 ]; then
      cd "$cur" 2>/dev/null || return 1
      __record_dir_mru "$cur"
      return 0
    fi
    [ -d "$target" ] && cur="$target"
  done
}

# ディレクトリ選択のトップ画面。1画面を短く保ち、上下キー + Enter だけで
# 「最近使った / 開発 / 案件 / 実フォルダを辿る / Home」のどこへでも入れるようにする。
__launch_dir_menu() {
  local direct="${1:-}"
  if [ -n "$direct" ]; then
    __select_launch_root "$direct"
    return
  fi
  __open_menu_fd
  while true; do
    local mru_count=0
    if [ -f "$__DIR_MRU_FILE" ]; then
      mru_count=$(grep -c . "$__DIR_MRU_FILE" 2>/dev/null || echo 0)
    fi
    local dev_count anken_count
    __load_roots_section dev;   dev_count=${#__PICK_LABELS[@]}
    __load_roots_section anken; anken_count=${#__PICK_LABELS[@]}

    local t_labels=() t_kinds=()
    if [ "$mru_count" -gt 0 ]; then
      t_labels+=("最近使った  (${mru_count})"); t_kinds+=("mru")
    fi
    t_labels+=("開発  (${dev_count})");   t_kinds+=("dev")
    t_labels+=("案件  (${anken_count})"); t_kinds+=("anken")
    t_labels+=("フォルダを辿る"); t_kinds+=("browse")
    t_labels+=("Home"); t_kinds+=("home")

    __PICK_LABELS=("${t_labels[@]}")
    __PICK_PATHS=()
    local k
    for k in "${t_kinds[@]}"; do
      case "$k" in
        home) __PICK_PATHS+=("$HOME") ;;
        *) __PICK_PATHS+=("") ;;
      esac
    done

    __pick_list "Change directory        now: $(__short_path "$(pwd)")" || return
    case "${t_kinds[$__PICK_INDEX]}" in
      mru)    __select_launch_root mru && return ;;
      dev)    __select_launch_root dev && return ;;
      anken)  __select_launch_root anken && return ;;
      browse) __browse_launch_dirs && return ;;
      home)   cd "$HOME" 2>/dev/null && __record_dir_mru "$HOME"; return ;;
    esac
  done
}

if [ -z "$cmd" ]; then
  __open_menu_fd
  options=(
    "Claude Code"
    "Codex"
    "claude-codex"
    "Grok"
    "claude-codex (Open Models)"
    "agy"
    "Hermes"
    "Oh My Pi"
    "ChatGPT (Web)"
    "Gemini (Web)"
    "Grok (Web)"
    "Claude.ai (Web)"
    "NotebookLM (Web)"
    "Browser (Web)"
    "Claude Code (resume)"
    "Codex (resume)"
    "claude-codex (resume)"
    "Grok (resume)"
    "Custom..."
    "Change directory (開発)..."
    "Change directory (案件)..."
    "Change directory (最近・フォルダを辿る)..."
    "ChatGPT dots (Web)"
    "Grok Bot (アプリ)"
    "Cursor"
    "agy (resume)"
  )

  # options / commands と同じ並び。model / effort を取れる行だけ target を持つ
  # (→ か m で起動スペックのメニューに入れる行)。長さの一致は
  # tests/test_launcher_catalog_contract.py が検査する。
  spec_targets=(
    "claude"
    "codex"
    "claude-codex"
    "grok"
    "claude-codex-open"
    "agy"
    ""
    "omp"
    "" "" "" "" "" ""
    "" "" "" ""
    ""
    "" "" ""
    ""
    ""
    "cursor"
    ""
  )

  commands=(
    "claude --allow-dangerously-skip-permissions --permission-mode auto"
    "codex --no-alt-screen"
    "claude-codex --backend gpt"
    "grok --no-alt-screen --permission-mode auto"
    "claude-codex --backend fcc"
    "agy"
    "$HOME/AppData/Local/hermes/bin/hermes.exe"
    "$__MYCMUX_OMP_COMMAND --allow-home"
    "__web_chatgpt__"
    "__web_gemini__"
    "__web_grok__"
    "__web_claude__"
    "__web_notebooklm__"
    "__web_browser__"
    "claude --allow-dangerously-skip-permissions --permission-mode auto --resume"
    "codex resume --no-alt-screen"
    "claude-codex --resume"
    "__grok_picker__"
    "__custom__"
    "__dir_dev__"
    "__dir_anken__"
    "__dir__"
    "__web_dots__"
    "__app_grokbot__"
    "cursor-agent"
    "agy --continue"
  )

  selected=0
  count=${#options[@]}
  tput civis >&$__CMUX_MENU_FD 2>/dev/null
  trap 'tput cnorm >&$__CMUX_MENU_FD 2>/dev/null' EXIT

  draw_menu() {
    printf "\033[H\033[2J" >&$__CMUX_MENU_FD
    echo "" >&$__CMUX_MENU_FD
    echo "  Launch:  [dir: $(pwd -W 2>/dev/null || pwd)]" >&$__CMUX_MENU_FD
    echo "" >&$__CMUX_MENU_FD
    for i in "${!options[@]}"; do
      local num=$((i + 1))
      if [ $i -eq $selected ]; then
        echo "> ${num}. ${options[$i]}" >&$__CMUX_MENU_FD
      else
        echo "  ${num}. ${options[$i]}" >&$__CMUX_MENU_FD
      fi
    done
    echo "" >&$__CMUX_MENU_FD
    echo "  ^v: move   Enter/number: select   ->/m: model   フォルダ d:開発 a:案件   /: custom   Esc/q: shell" >&$__CMUX_MENU_FD
  }

  # 選択中の項目がメニュー内で完結するものなら処理して 0 (メニュー継続) か 2 (起動済み) を返す。
  # 1 を返したときだけ呼び出し側が break して cmd を eval する。
  __try_selected_menu_command() {
    case "${commands[$selected]}" in
      __app_grokbot__)
        tput cnorm >&$__CMUX_MENU_FD 2>/dev/null
        __close_menu_fd 2>/dev/null || true
        __open_grokbot_app
        return 2
        ;;
      __web_chatgpt__|__web_gemini__|__web_grok__|__web_claude__|__web_notebooklm__|__web_browser__|__web_dots__)
        # 実処理は __open_web_tab (MYCMUX_LAUNCH_TARGET と共有)。
        # ここはメニューを畳んで結果を返すだけ。
        tput cnorm >&$__CMUX_MENU_FD 2>/dev/null
        __close_menu_fd 2>/dev/null || true
        __open_web_tab_from_pseudo_command "${commands[$selected]}"
        return 2
        ;;
      __dir_dev__|__dir_anken__|__dir__)
        # ディレクトリを変えたら選択を先頭 (Claude Code) に戻す
        case "${commands[$selected]}" in
          __dir_dev__)   __launch_dir_menu dev ;;
          __dir_anken__) __launch_dir_menu anken ;;
          *)             __launch_dir_menu ;;
        esac
        selected=0
        draw_menu
        return 0
        ;;
    esac
    return 1
  }

  draw_menu

  while true; do
    __read_menu_event
    case "$__MENU_EVENT" in
      eof|quit|esc)
        tput cnorm >&$__CMUX_MENU_FD 2>/dev/null
        return 0 2>/dev/null || exit 0
        ;;
      up) ((selected--)); [ $selected -lt 0 ] && selected=$((count - 1)) ;;
      down) ((selected++)); [ $selected -ge $count ] && selected=0 ;;
      enter)
        __try_selected_menu_command
        __try_status=$?
        if [ $__try_status -eq 0 ]; then
          continue
        elif [ $__try_status -eq 2 ]; then
          return 0 2>/dev/null || exit 0
        fi
        break
        ;;
      slash) selected=18; break ;;
      # → / m はこの行の model と effort を選んでから起動する。Enter と数字キーは
      # 触っていない — 従来どおり CLI の既定で即起動する。
      right)
        if __launch_spec_menu "${spec_targets[$selected]}" "${options[$selected]}"; then
          break
        fi
        draw_menu
        ;;
      dirkey) __launch_dir_menu dev ;;
      ankenkey) __launch_dir_menu anken ;;
      digit)
        case "$__MENU_DIGIT" in
          1)
            if __mycmux_read_key_with_timeout k2 0.15; then
              case "$k2" in
                0) selected=9 ;;
                1) selected=10 ;;
                2) selected=11 ;;
                3) selected=12 ;;
                4) selected=13 ;;
                5) selected=14 ;;
                6) selected=15 ;;
                7) selected=16 ;;
                8) selected=17 ;;
                9) selected=18 ;;
                *) selected=0 ;;
              esac
            else
              selected=0
            fi
            __try_selected_menu_command
            __try_status=$?
            if [ $__try_status -eq 0 ]; then
              continue
            elif [ $__try_status -eq 2 ]; then
              return 0 2>/dev/null || exit 0
            fi
            break
            ;;
          0)
            selected=9
            __try_selected_menu_command
            __try_status=$?
            if [ $__try_status -eq 0 ]; then
              continue
            elif [ $__try_status -eq 2 ]; then
              return 0 2>/dev/null || exit 0
            fi
            break
            ;;
          *)
            selected=$((__MENU_DIGIT - 1))
            __try_selected_menu_command
            __try_status=$?
            if [ $__try_status -eq 0 ]; then
              continue
            elif [ $__try_status -eq 2 ]; then
              return 0 2>/dev/null || exit 0
            fi
            break
            ;;
        esac
        ;;
    esac
    draw_menu
  done

  tput cnorm >&$__CMUX_MENU_FD 2>/dev/null
  printf "\033[H\033[2J" >&$__CMUX_MENU_FD
  cmd="${commands[$selected]}"
  # "__dir__" 系はメニュー内で処理済みのはずだが、万一漏れても eval しない
  case "$cmd" in __dir__|__dir_dev__|__dir_anken__) cmd="" ;; esac
fi

if [ "$cmd" = "__custom__" ]; then
  __prompt_custom_command
  if [ -z "$cmd" ]; then
    return 0 2>/dev/null || exit 0
  fi
fi

# MYCMUX_LAUNCH_TARGET=web-* で来た場合。Web ペインはプロセスではないので eval せず、
# ここで開いてシェルに戻る (メニュー経由の場合は既に処理済みでここには来ない)。
case "$cmd" in
  __grok_picker__)
    __launch_grok_picker
    cmd=""
    ;;
  __app_grokbot__)
    __open_grokbot_app
    return 0 2>/dev/null || exit 0
    ;;
  __web_chatgpt__|__web_gemini__|__web_grok__|__web_claude__|__web_notebooklm__|__web_browser__|__web_dots__)
    __open_web_tab_from_pseudo_command "$cmd"
    cmd=""
    ;;
esac

if [ -n "$cmd" ]; then
  if [[ "$cmd" == *"fugu"* ]]; then
    __ensure_fugu_env
  fi
  if [[ "$cmd" == claude || "$cmd" == claude\ * ]]; then
    __trust_claude_cwd
  fi
  if __claude_needs_new_session_id "$cmd"; then
    __project_dir="$(__get_claude_project_dir)"
    __sid="$(__stable_new_session_id "$__project_dir")"
    if [ -n "$__sid" ]; then
      __mycmux_record_claude_launch "$__sid" || { return 0 2>/dev/null || exit 0; }
      __write_session_mapping "$MYCMUX_PANE_SESSION_ID" "claude" "$__sid"
      cmd="claude --session-id $__sid${cmd#claude}"
    elif [ -n "${__MYCMUX_PROFILE:-}" ]; then
      printf '%s\n' 'Could not allocate an ID for the new Claude conversation.' >&2
      return 0 2>/dev/null || exit 0
    fi
  fi
  if __grok_needs_new_session_id "$cmd"; then
    __sid="$(__grok_new_session_id)"
    if [ -n "$__sid" ]; then
      __write_session_mapping "$MYCMUX_PANE_SESSION_ID" "grok" "$__sid"
      cmd="grok --session-id $__sid${cmd#grok}"
    fi
  fi
  cmd="$(__add_launch_spec_to_cmd "$cmd")"
  __track_command_session "$cmd" "$MYCMUX_PANE_SESSION_ID"
  case "$cmd " in
    grok\ *" --continue "*) __MYCMUX_PENDING_LAUNCH_KIND=resume ;;
    claude\ *|claude-codex\ *|codex\ *|grok\ *) __MYCMUX_PENDING_LAUNCH_KIND=new ;;
  esac
  if [ -n "${__CMUX_MENU_FD:-}" ]; then
    echo "Starting..." >&$__CMUX_MENU_FD
    echo "" >&$__CMUX_MENU_FD
  fi
  case "$cmd" in cursor-agent|cursor-agent\ *) cmd="__mycmux_cursor${cmd#cursor-agent}" ;; esac
  # agy draws light-background colors that no terminal theme can remap. The
  # assignment prefix keeps NO_COLOR off the shell that follows.
  case "${cmd%% *}" in agy|antigravity|gemini) cmd="NO_COLOR=1 $cmd" ;; esac
  # Added after the tracking above, which classifies a launch by its command text.
  # Git Bash would otherwise rewrite the leading slash into a Windows path.
  case "${cmd%% *}:${__MYCMUX_LAUNCH_SKILL:-}" in
    claude-codex:/*|grok:/*) MSYS2_ARG_CONV_EXCL="${MSYS2_ARG_CONV_EXCL:+$MSYS2_ARG_CONV_EXCL;}$__MYCMUX_LAUNCH_SKILL" eval "$cmd '$__MYCMUX_LAUNCH_SKILL'" ;;
    *) eval "$cmd" ;;
  esac
fi

[ -f "$__LAUNCH_RUNTIME_DIR/bin/launcher.local.sh" ] && . "$__LAUNCH_RUNTIME_DIR/bin/launcher.local.sh" || true
