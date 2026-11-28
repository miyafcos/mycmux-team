// Keep in sync with lib.rs startup removal and SocketListener persistence.
// A parent's one-shot instruction must never become a new tab's instruction.
export const EPHEMERAL_LAUNCH_ENV_KEYS = new Set([
  "MYCMUX_RESUME",
  "MYCMUX_SESSION_ID",
  "MYCMUX_AGENT_KIND",
  "MYCMUX_RESUME_FORK",
  "MYCMUX_LAUNCH_TARGET",
  "MYCMUX_LAUNCH_ACCOUNT",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CODEX_HOME",
  "GROK_HOME",
  "CODEX_SQLITE_HOME",
  "GROK_AUTH_PATH",
  "MYCMUX_GROK_KEEPALIVE",
  "GROK_LEADER_SOCKET",
  "MYCMUX_ACCOUNT_HOME_KIND",
  "MYCMUX_CLI_LOGIN_ID",
  "MYCMUX_LAUNCH_COMMAND",
  "MYCMUX_LAUNCH_MODEL",
  "MYCMUX_LAUNCH_EFFORT",
  "MYCMUX_HANDOFF",
  "MYCMUX_HANDOFF_FROM",
  "MYCMUX_HANDOFF_PROMPT_FILE",
  "MYCMUX_HANDOFF_FROM_SESSION",
  "MYCMUX_HANDOFF_LAUNCH_KIND",
  "MYCMUX_LAUNCH_KIND",
  "MYCMUX_CODEX_RESTORE_REASON",
  "MYCMUX_CODEX_RESTORE_GENERATION",
  "MYCMUX_PANE_SESSION_ID",
  "MYCMUX_TAB_ID",
  "MYCMUX_HTML_OUT",
  "MYCMUX_MARKDOWN_OUT",
  "MYCMUX_ARTIFACTS_DIR",
  "MYCMUX_RUNTIME_DIR",
  "MYCMUX_TEST_PROFILE",
  "MYCMUX_HOOK_CAP",
  "__CMUX_LAUNCHER_DONE",
]);

export function buildSpawnLaunchEnv(
  inherited: Record<string, string> | undefined,
  explicit?: Record<string, string>,
): Record<string, string> {
  const env = Object.fromEntries(
    Object.entries(inherited ?? {}).filter(([key]) => !EPHEMERAL_LAUNCH_ENV_KEYS.has(key.toUpperCase())),
  );
  const explicitEnv = Object.fromEntries(
    Object.entries(explicit ?? {}).filter(([key]) => key.toUpperCase() !== "MYCMUX_GROK_KEEPALIVE"),
  );
  // An explicit empty map also prevents the UI from falling back to pane env.
  return { ...env, ...explicitEnv };
}
