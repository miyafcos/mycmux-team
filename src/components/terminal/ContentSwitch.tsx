import type { PaneTab } from "../../types";
import { resolveAgentConversationKind } from "../../lib/agentConversationKind";
import { resolveTabMark } from "../../lib/tabMark";
import { useAgentTabViewStore } from "../../stores/agentTabViewStore";
import { usePaneMetadataStore } from "../../stores/paneMetadataStore";
import { useSettingsStore } from "../../stores/settingsStore";
import { isAgentConversationKind } from "./agentTabConversationModel";
import { agentTabStrings } from "./agentTabStrings";

/** What a tab shows, its terminal or its conversation. A pane's bar and a detached window both ask here. */
export function useTabContent(tabId: string) {
  const setting = useSettingsStore(s => s.agentTabContent);
  const drawn = useAgentTabViewStore(s => Boolean(s.conversationTabs[tabId]));
  const chosen = useAgentTabViewStore(s => s.views[tabId]);
  const visiting = useAgentTabViewStore(s => Boolean(s.visits[tabId]));
  const closeHistoryCover = useAgentTabViewStore(s => s.historyClosers[tabId]);
  const held = useAgentTabViewStore(s => Boolean(s.waitingTabs[tabId]));
  // History temporarily covers the tab and can be closed by choosing the conversation.
  const selected = drawn || (!visiting && !closeHistoryCover && (chosen ?? setting) === "conversation");
  const waiting = selected && !drawn;
  // Readable, and held back only for someone who is writing: asking for it shows it.
  const ask = waiting && held ? () => useAgentTabViewStore.getState().requestConversation(tabId) : undefined;
  const disabled = waiting && !ask && chosen !== "conversation";
  const change = () => {
    if (!tabId) return;
    useAgentTabViewStore.getState().setView(tabId, selected ? "terminal" : "conversation");
    if (!selected) closeHistoryCover?.();
  };
  // The terminal of a visit goes away by itself, until a person chooses it.
  const stay = visiting && !drawn ? () => useAgentTabViewStore.getState().setView(tabId, "terminal") : undefined;
  return { drawn, selected, waiting, disabled, change, stay, ask };
}

export function ContentSwitch({ drawn, selected, waiting, disabled, change, stay, ask }: ReturnType<typeof useTabContent>) {
  const reason = ask ? agentTabStrings.contentSwitchHeld
    : disabled ? agentTabStrings.contentSwitchUnavailable : waiting ? agentTabStrings.contentSwitchWaiting : undefined;
  return <div className="pane-agent-content-switch" role="group" aria-label={agentTabStrings.switchGroup}>
    <button type="button" aria-pressed={!drawn} onClick={selected ? change : stay}>{agentTabStrings.terminalButton}</button>
    <button type="button" aria-pressed={drawn} data-waiting={waiting || undefined} disabled={disabled}
      title={reason} aria-description={reason} onClick={selected ? ask : change}>{agentTabStrings.conversationShort}</button>
  </div>;
}

/** A detached window has no tab bar, so its heading carries the switch. */
export function DetachedContentSwitch({ tab }: { tab: PaneTab }) {
  const metadata = usePaneMetadataStore(s => s.metadata[tab.sessionId]);
  const volatile = usePaneMetadataStore(s => s.volatileMetadata[tab.sessionId]);
  const content = useTabContent(tab.id);
  const terminal = tab.type === undefined || tab.type === "terminal";
  if (!terminal || !isAgentConversationKind(resolveAgentConversationKind(volatile, metadata?.agentKind, resolveTabMark(tab)?.kind))) return null;
  return <ContentSwitch {...content} />;
}
