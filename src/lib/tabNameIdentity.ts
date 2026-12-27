// A sweep can identify a conversation without loading the naming prompt, which depends on grouping.
import type { PaneMetadata, PaneVolatileMetadata } from "../stores/paneMetadataStore";
import type { PaneTab } from "../types";
import { normalizeDisplayAgentKind, presentationAgentSessionId } from "./agentDisplayKind";
import type { PtyMetadataSnapshot } from "./ipc";
import { resolveTabMark } from "./tabMark";

export type KeyTab = Pick<PaneTab, "id"> & Partial<PaneTab>;

export function namingObservation(pty: PtyMetadataSnapshot[string] | undefined) {
  return pty ? {
    ptyAlive: true, liveAgentObservationKnown: true, liveAgentSeen: true,
    liveAgentKind: pty.live_agent_kind === undefined && pty.agent_active ? pty.agent_kind : pty.live_agent_kind,
    liveAgentSessionId: pty.agent_session_trusted === false || (!pty.agent_active && !pty.live_agent_kind)
      ? undefined : pty.agent_session_id ?? pty.claude_session_id,
  } : undefined;
}

/** Keep provisional tab numbers separate even if they equal a real conversation number. */
export function namingKey(tab: { kind: string; accountId?: string; agentSessionId?: string; tabId: string }): string {
  return JSON.stringify([tab.kind, tab.accountId ?? "", tab.agentSessionId ? "conversation" : "tab", tab.agentSessionId || tab.tabId]);
}

/** Use the same trusted observation and saved identity for the reader and every window. */
export function tabNameIdentity(tab: KeyTab, metadata?: PaneMetadata, live?: PaneVolatileMetadata) {
  const savedKind = metadata?.agentKind ?? tab.agentKind;
  const savedId = metadata?.agentSessionId ?? tab.agentSessionId ?? metadata?.claudeSessionId ?? tab.claudeSessionId;
  // A shell reading can interrupt startup or a running CLI. A confirmed exit clears the saved ID.
  const keepSaved = live?.liveAgentKind === null && (!live.liveAgentSeen || !!savedId);
  const observed = live && live.ptyAlive !== false && live.liveAgentObservationKnown !== false && !keepSaved
    ? live.liveAgentKind : undefined;
  const mark = resolveTabMark({ ...tab, agentKind: savedKind }, observed);
  const display = normalizeDisplayAgentKind(mark?.kind) ?? (observed === undefined
    ? normalizeDisplayAgentKind(tab.agentId) ?? (tab.claudeSessionId ? "claude" : null) : null);
  const kind = display === "antigravity" ? "agy"
    : display === "claude" && savedKind === "claude-codex" ? savedKind : display ?? "";
  const saved = savedKind && savedKind !== kind ? undefined : savedId;
  const trusted = observed && normalizeDisplayAgentKind(observed) === display ? live?.liveAgentSessionId : undefined;
  return {
    kind, accountId: tab.agentAccountId ?? tab.launchEnv?.MYCMUX_LAUNCH_ACCOUNT, tabId: tab.id,
    agentSessionId: presentationAgentSessionId(kind, observed ? live : undefined, trusted || saved) || undefined,
  };
}
