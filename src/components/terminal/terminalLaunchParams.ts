/**
 * PTY launch parameters for a terminal session, plus the pure mapping onto the
 * createSession() argument shape.
 *
 * Why this exists (B-1 stale closure):
 * XTermWrapper's terminal effect is deliberately keyed on [sessionId] only — it
 * must NOT re-run when launch parameters change, because re-running disposes and
 * respawns the terminal. But the effect attaches the PTY asynchronously, and
 * TerminalPane recomputes `launchEnv` / `args` when the saved agent session for
 * the tab resolves after mount (the agent-session-mapping IPC in App.tsx races
 * the first render of the pane). Reading the props straight out of the effect
 * closure freezes them at mount time, so a resume that resolves during the
 * attach window silently degrades `claude --resume` to a fresh session.
 *
 * The fix is a latest-value ref: the effect keeps its [sessionId] deps, but the
 * launch-time reads go through a ref that every render refreshes, so the values
 * handed to the backend are the freshest ones that exist at the moment the PTY
 * is actually spawned.
 */
import type { AgentSessionKind } from "../../types";

export interface TerminalLaunchParams {
  command: string;
  args: string[];
  cwd?: string;
  agentAccountId?: string;
  launchEnv?: Record<string, string>;
  restoreReason?: "saved-codex-pane";
}

export interface TerminalLaunchRequest {
  command: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string>;
  restoreReason?: "saved-codex-pane";
}

/**
 * Map the current launch parameters onto the createSession() arguments.
 * Pure by design so the "uses the latest values" behavior is unit-testable
 * without mounting a terminal.
 */
export function buildLaunchRequest(params: TerminalLaunchParams): TerminalLaunchRequest {
  return {
    command: params.command,
    args: params.args ?? [],
    cwd: params.cwd,
    // Historical behavior: an absent env is sent as undefined (backend treats it
    // as "no frontend env"); an empty object is still forwarded as-is.
    env: params.launchEnv || undefined,
    ...(params.restoreReason ? { restoreReason: params.restoreReason } : {}),
  };
}

/** Rebuild only this tab's selector; pane/parent secrets are never a source. */
export function applyTabAccountToLaunchEnv(env: Record<string, string>, kind: string | undefined, accountId: string | undefined): void {
  for (const key of Object.keys(env)) {
    if (["CLAUDE_CODE_OAUTH_TOKEN", "MYCMUX_LAUNCH_ACCOUNT", "CODEX_HOME", "GROK_HOME", "CODEX_SQLITE_HOME", "GROK_AUTH_PATH", "GROK_LEADER_SOCKET", "MYCMUX_ACCOUNT_HOME_KIND"].includes(key.toUpperCase())) delete env[key];
  }
  if (kind === "grok-resume") kind = "grok";
  // Saved IDs are validated by the backend: a corrupt ID must fail, not fall back.
  if (kind && ["claude", "codex", "grok"].includes(kind) && accountId !== undefined) {
    env.MYCMUX_LAUNCH_ACCOUNT = accountId;
    // With no conversation ID the backend scrubs AGENT_KIND; keep the target explicit.
    if (!env.MYCMUX_LAUNCH_TARGET && !env.MYCMUX_SESSION_ID) env.MYCMUX_LAUNCH_TARGET = kind;
  }
}

// Match the supported executable/shim and node/bun entry points used by the
// launcher and the Rust process detector. Arbitrary script paths are not agents.
function recoveryAgentPrefix(command: string, args: string[]): number | null {
  const leaf = command.replace(/\\/g, "/").split("/").pop()?.toLowerCase().replace(/\.(exe|cmd|bat|com)$/, "");
  if (["claude", "claude-codex", "codex", "grok"].includes(leaf ?? "")) return 0;
  if (leaf !== "node" && leaf !== "bun") return null;
  if ([command, args[0] ?? ""].some(path => path.replace(/\\/g, "/").toLowerCase().includes("/openai/codex/runtimes/cua_node/"))) return null;
  const script = args[0]?.replace(/\\/g, "/").toLowerCase().split("/");
  const name = script?.[script.length - 1], parent = script?.[script.length - 2];
  if (["claude.js", "claude-codex.js", "codex.js", "grok.js"].includes(name ?? "")
    || (name === "cli.js" && ["claude", "claude-code", "claude-codex", "grok"].includes(parent ?? ""))
    || (name === "wrapper.js" && parent === "claude")) return 1;
  return null;
}

function withoutRecoveryIdentity(args: string[]): string[] {
  const result: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    // The option terminator makes the remaining arguments prompt data.
    if (arg === "--") { result.push(...args.slice(index)); break; }
    if (["--resume", "-r", "--session-id"].includes(arg)) {
      if (args[index + 1] && !args[index + 1].startsWith("-")) index++;
    } else if (!/^(--resume|-r|--session-id)=/.test(arg)) {
      result.push(arg);
    }
  }
  return result;
}

// Skip option values before interpreting a Codex subcommand or resume target.
function nextCodexPositional(args: string[], start = 0, pastTerminator = false): number | null {
  const values = ["-p", "--profile", "-c", "--config", "-m", "--model", "-s", "--sandbox",
    "-a", "--ask-for-approval", "-C", "--cd", "--add-dir", "--local-provider",
    "--enable", "--disable", "-i", "--image"];
  for (let index = start; index < args.length; index++) {
    if (args[index] === "--") return pastTerminator && index + 1 < args.length ? index + 1 : null;
    if (values.includes(args[index])) index++;
    else if (!args[index].startsWith("-")) return index;
  }
  return null;
}

// A restored tab can retain the selected Codex record after launch flags have been cleared.
export function matchesCodexListSource(source: string | undefined, id: string | undefined): boolean {
  if (!source || !id || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(id)) return false;
  return source.endsWith(id + ".jsonl") || source.endsWith(id + ".jsonl.zst");
}

export function buildAgentRecoveryLaunch(params: TerminalLaunchParams, kind: string, sessionId: string, fresh: boolean): TerminalLaunchParams {
  const env: Record<string, string> = { ...params.launchEnv, MYCMUX_AGENT_KIND: kind, MYCMUX_SESSION_ID: sessionId, MYCMUX_RESUME: kind };
  applyTabAccountToLaunchEnv(env, kind, params.agentAccountId ?? params.launchEnv?.MYCMUX_LAUNCH_ACCOUNT);
  if (!fresh && kind === "codex" && matchesCodexListSource(env.MYCMUX_CODEX_LIST_SOURCE, sessionId)) {
    env.MYCMUX_LAUNCH_KIND = "list-resume";
  } else {
    delete env.MYCMUX_CODEX_LIST_SOURCE;
  }
  if (fresh && env.MYCMUX_LAUNCH_KIND === "list-resume") delete env.MYCMUX_LAUNCH_KIND;
  const prefix = recoveryAgentPrefix(params.command, params.args);
  let args = [...params.args];
  if (prefix !== null) {
    const executableArgs = args.slice(0, prefix);
    args = withoutRecoveryIdentity(args.slice(prefix));
    if (kind === "codex") {
      const subcommand = nextCodexPositional(args);
      if (subcommand !== null && args[subcommand] === "resume") {
        const terminator = args.indexOf("--", subcommand + 1);
        const selectors = args.slice(subcommand + 1, terminator < 0 ? undefined : terminator);
        // With --last, Codex treats the first positional as the prompt.
        const target = selectors.includes("--last") ? null : nextCodexPositional(args, subcommand + 1, true);
        if (target !== null) args.splice(target, 1);
        args.splice(subcommand, 1);
        const promptStart = args.indexOf("--");
        args = args.filter((arg, index) => (promptStart >= 0 && index >= promptStart)
          || !["--last", "--all", "--include-non-interactive"].includes(arg));
      }
      if (!fresh) args.unshift("resume", sessionId);
    } else {
      const promptStart = args.indexOf("--");
      args.splice(promptStart < 0 ? args.length : promptStart, 0, fresh ? "--session-id" : "--resume", sessionId);
    }
    args = [...executableArgs, ...args];
  }
  // List resumes use the validated session ID even when the command is a shell.
  if (prefix !== null || env.MYCMUX_LAUNCH_KIND === "list-resume") {
    delete env.MYCMUX_LAUNCH_TARGET;
  } else {
    // The existing launcher owns shell quoting and provider-specific options.
    env.MYCMUX_LAUNCH_TARGET = kind;
  }
  if (fresh) {
    // A new conversation is not a resume: the backend would look for a transcript that cannot exist yet.
    for (const key of ["MYCMUX_RESUME", "MYCMUX_SESSION_ID", "MYCMUX_AGENT_KIND", "MYCMUX_RESUME_FORK", "MYCMUX_CODEX_RESTORE_REASON"]) delete env[key];
    return { ...params, args, launchEnv: env, restoreReason: undefined };
  }
  return { ...params, args, launchEnv: env };
}

/**
 * What the tab remembers after a recovery. A new conversation only has the id
 * its arguments carry; a launcher or Codex chooses its own, reported later.
 */
export function recoveredSessionMarker(launch: TerminalLaunchParams, kind: AgentSessionKind, sessionId: string, fresh: boolean) {
  const id = !fresh || launch.args.includes(sessionId) ? sessionId : undefined;
  return { agentKind: kind, agentSessionId: id, claudeSessionId: kind === "claude" ? id : undefined };
}
