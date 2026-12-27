import { fitPresentedName, shortAutomaticName, UNKNOWN_AUTO_NAME } from "./autoNamePolicy";
import { isAutomaticNameTarget, preferredTabName } from "./autoNameOwnership";
import { isAiTabName } from "./tabNameStore";
import { AGENT_DISPLAY_NAMES, COMMAND_DISPLAY_KINDS, normalizeDisplayAgentKind } from "./agentDisplayKind";
import { getAgent } from "./agents";
import { isCliStarting, resolveTabMark } from "./tabMark";
import type { PaneTab } from "../types";
import type { PaneTabConfig } from "./ipc";
import { usePaneMetadataStore, type PaneMetadata, type PaneVolatileMetadata } from "../stores/paneMetadataStore";

type LabelTab = Pick<PaneTab, "label" | "labelSource" | "displayName">
  & Partial<Pick<PaneTab, "agentId" | "sessionId" | "cwd" | "displayNameSource" | "type" | "launchEnv" | "commandArgv" | "lastProcess" | "claudeSessionId" | "declaredTarget" | "presetId">>
  // Lists made elsewhere carry the kind as plain text; an unknown one gets no mark.
  & { agentKind?: string };

const SHELL_NAMES: Record<string, string> = { powershell: "PowerShell", pwsh: "PowerShell", cmd: "cmd", bash: "bash", zsh: "zsh", sh: "sh", fish: "fish", nu: "nu" };

function shellName(...commands: (string | undefined)[]): string {
  for (const command of commands) {
    const leaf = command?.trim().split(/[\\/]/).pop()?.toLowerCase().replace(/\.exe$/, "") ?? "";
    if (Object.prototype.hasOwnProperty.call(SHELL_NAMES, leaf)) return SHELL_NAMES[leaf];
  }
  return "端末";
}

export function tabServiceName(tab: LabelTab, metadata: PaneMetadata | undefined, volatile: PaneVolatileMetadata | undefined): string | undefined {
  const saved = metadata?.agentKind ?? tab.agentKind ?? (metadata?.claudeSessionId || tab.claudeSessionId ? "claude" : undefined);
  // The shell that starts a CLI is not what the tab was opened for.
  const live = volatile?.ptyAlive === true && volatile.liveAgentObservationKnown !== false && !isCliStarting(volatile)
    ? volatile.liveAgentKind : undefined;
  const observed = normalizeDisplayAgentKind(live);
  // A plain shell names itself. Named tabs keep the saved service in the close dialog.
  if (live !== undefined && !observed && !preferredTabName(tab) && tab.type !== "web") return undefined;
  // claude-codex can be observed as Claude Code while running its terminal UI.
  const kind = observed === "claude" && saved === "claude-codex" ? saved : observed;
  const mark = resolveTabMark({ ...tab, type: tab.type ?? "terminal", agentKind: saved as PaneTab["agentKind"] }, kind ?? undefined);
  if (mark) return mark.label;
  const agent = getAgent(tab.agentId ?? "");
  const target = normalizeDisplayAgentKind(tab.declaredTarget ?? tab.launchEnv?.MYCMUX_AGENT_KIND ?? tab.launchEnv?.MYCMUX_RESUME)
    ?? normalizeDisplayAgentKind(tab.launchEnv?.MYCMUX_LAUNCH_TARGET) ?? normalizeDisplayAgentKind(tab.agentId)
    ?? COMMAND_DISPLAY_KINDS[agent?.command ?? ""];
  return target ? AGENT_DISPLAY_NAMES[target] : agent && agent.id !== "shell-starter" && agent.id !== "shell" ? agent.name : undefined;
}

/** "service · folder" for a tab nothing has named: the same words on every screen. */
function unnamedTabLabel(tab: LabelTab, metadata: PaneMetadata | undefined, volatile: PaneVolatileMetadata | undefined): string {
  const folder = (metadata?.cwd ?? tab.cwd)?.replace(/\\/g, "/").split("/").filter(Boolean).pop();
  const service = tabServiceName(tab, metadata, volatile)
    ?? shellName(volatile?.processTitle, tab.commandArgv?.[0], getAgent("shell")?.command);
  return folder ? `${service} · ${folder}` : service;
}

// Check ownership when reading, since a rename can follow the last page event.
export function browserTabTitle(
  tab: LabelTab,
  volatileMetadataBySession: Record<string, PaneVolatileMetadata | undefined> = usePaneMetadataStore.getState().volatileMetadata,
): string | undefined {
  if (tab.type === "web" && tab.presetId === "browser" && tab.labelSource !== "user" && tab.labelSource !== "ai"
    && (!tab.label || ["Browser", "browser", "ブラウザ"].includes(tab.label))
    && (!tab.displayName || tab.displayNameSource === "auto")) {
    return volatileMetadataBySession?.[tab.sessionId ?? ""]?.browserTitle || undefined;
  }
}

export function getTabDisplayFullLabel(
  tab: LabelTab,
  isTabActive = true,
  metadataBySession: Record<string, PaneMetadata | undefined> = usePaneMetadataStore.getState().metadata,
  volatileMetadataBySession: Record<string, PaneVolatileMetadata | undefined> = usePaneMetadataStore.getState().volatileMetadata,
): string {
  void isTabActive;
  const title = browserTabTitle(tab, volatileMetadataBySession);
  if (title) return title;
  const name = preferredTabName(tab);
  if (name) return name;
  if (tab.type === "launcher") return "起動先を選択";
  const metadata = metadataBySession?.[tab.sessionId ?? ""];
  if (tab.type && tab.type !== "terminal") {
    return (metadata?.cwd ?? tab.cwd)?.replace(/\\/g, "/").split("/").pop() || (getAgent(tab.agentId ?? "")?.name ?? "タブ");
  }
  return unnamedTabLabel(tab, metadata, volatileMetadataBySession?.[tab.sessionId ?? ""]);
}

export function getTabDisplayLabel(...args: Parameters<typeof getTabDisplayFullLabel>): string {
  const full = getTabDisplayFullLabel(...args);
  const tab = args[0];
  if (tab.displayNameSource !== "auto" || !isAutomaticNameTarget(tab) || !preferredTabName(tab) || isAiTabName(full)) return full;
  const short = shortAutomaticName(full);
  return short.startsWith(UNKNOWN_AUTO_NAME) ? fitPresentedName(full, 20) : short;
}

/** The same name for a saved row, such as a tab another window holds. */
export function getTabConfigLabel(tab: PaneTabConfig): string {
  return getTabDisplayLabel({
    label: tab.label ?? undefined, labelSource: tab.label_source ?? undefined,
    displayName: tab.display_name ?? undefined, displayNameSource: tab.display_name_source ?? undefined,
    agentId: tab.agent_id, agentKind: tab.agent_kind ?? undefined, sessionId: tab.session_id ?? undefined,
    cwd: tab.cwd ?? undefined, type: tab.type ?? undefined, lastProcess: tab.last_process ?? undefined,
    launchEnv: tab.launch_env ?? undefined,
  });
}
